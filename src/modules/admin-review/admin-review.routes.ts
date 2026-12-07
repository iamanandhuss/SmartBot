import { Router, Request, Response, NextFunction } from 'express';
import { body, param, query } from 'express-validator';
import { prisma } from '../../config/database';
import { authenticate, requireManager } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { sendSuccess, sendPaginated } from '../../utils/response.utils';
import { ConflictError, NotFoundError } from '../../middleware/error.middleware';
import { AttendanceIngestionService } from '../attendance/attendance-ingestion.service';
import { AiParserService } from '../ai-parser/ai-parser.service';
import { buildAttendanceParseContext } from '../attendance/attendance-parse-context';
import { config } from '../../config/env';
import { AttendanceEventType, ParseStatus, ReviewStatus } from '@prisma/client';

const router = Router();
const ingestion = new AttendanceIngestionService();
const aiParser = new AiParserService();

// POST /admin-review/reprocess-pending — re-run updated parser rules on PENDING queue items
router.post(
  '/reprocess-pending',
  authenticate,
  requireManager,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const pendingItems = await prisma.aiReviewQueue.findMany({
        where: { status: ReviewStatus.PENDING },
        include: {
          telegramMessage: {
            include: {
              employee: { include: { workSchedules: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      });

      let resolved = 0;
      for (const item of pendingItems) {
        const tgMsg = item.telegramMessage;
        const employee = tgMsg.employee;
        if (!employee || !employee.isActive) continue;

        const trimmed = item.rawText.trim();
        const firstSpace = trimmed.search(/\s+/);
        let textForParser = trimmed;
        if (firstSpace > 0) {
          const firstToken = trimmed.slice(0, firstSpace);
          if (firstToken.toLowerCase() === employee.employeeCode.toLowerCase()) {
            textForParser = trimmed.slice(firstSpace).trim();
          }
        }

        const context = await buildAttendanceParseContext(
          employee.id,
          tgMsg.messageDate,
          employee.workSchedules
        );
        const parsed = await aiParser.parseMessage(textForParser, tgMsg.messageDate, context);

        if (
          parsed.isAttendanceMessage &&
          parsed.eventType !== AttendanceEventType.UNKNOWN &&
          parsed.confidence >= config.attendance.aiConfidenceThreshold
        ) {
          await ingestion.ingestFromAiResult({
            employee: employee as any,
            telegramMessageId: tgMsg.id,
            aiResult: parsed,
            messageDate: tgMsg.messageDate,
          });

          await prisma.telegramMessage.update({
            where: { id: tgMsg.id },
            data: { parseStatus: ParseStatus.PARSED },
          });

          await prisma.aiReviewQueue.update({
            where: { id: item.id },
            data: {
              status: ReviewStatus.AUTO_APPROVED,
              aiResponseJson: parsed as any,
              aiConfidence: parsed.confidence,
              failReason: null,
              reviewedById: req.user!.userId,
              reviewNote: 'Auto-resolved by re-running updated parser rules',
              reviewedAt: new Date(),
            },
          });

          resolved++;
        }
      }

      sendSuccess(res, {
        checked: pendingItems.length,
        resolved,
        remaining: pendingItems.length - resolved,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/link-employee',
  authenticate,
  requireManager,
  [param('id').notEmpty(), body('employeeId').isString().notEmpty()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const reviewId = String(req.params.id);
      const reviewItem = await prisma.aiReviewQueue.findUnique({ where: { id: reviewId } });
      if (!reviewItem) throw new NotFoundError('Review item', reviewId);
      if (reviewItem.status !== ReviewStatus.PENDING) {
        throw new Error('Only pending review items can be linked');
      }
      const employee = await prisma.employee.findFirst({
        where: { id: req.body.employeeId, isActive: true },
        select: { id: true },
      });
      if (!employee) throw new NotFoundError('Active employee', req.body.employeeId);

      await prisma.telegramMessage.update({
        where: { id: reviewItem.telegramMessageId },
        data: { employeeId: employee.id },
      });
      sendSuccess(res, { message: 'Telegram sender linked to employee' });
    } catch (err) {
      next(err);
    }
  }
);

// GET /admin-review?status=PENDING&page=1&limit=20
router.get(
  '/',
  authenticate,
  requireManager,
  [
    query('status').optional().isIn(['PENDING', 'APPROVED', 'REJECTED', 'AUTO_APPROVED']),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 20);
      const skip = (page - 1) * limit;
      const statusFilter = req.query.status as ReviewStatus | undefined;

      const where = statusFilter ? { status: statusFilter } : {};

      const [items, total] = await Promise.all([
        prisma.aiReviewQueue.findMany({
          where,
          include: {
            telegramMessage: {
              include: { employee: { select: { id: true, name: true, employeeCode: true } } },
            },
            reviewedBy: { select: { name: true, email: true } },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.aiReviewQueue.count({ where }),
      ]);

      sendPaginated(res, items, total, page, limit);
    } catch (err) {
      next(err);
    }
  }
);

// POST /admin-review/:id/approve
router.post(
  '/:id/approve',
  authenticate,
  requireManager,
  [
    param('id').notEmpty(),
    body('eventType').isIn(Object.values(AttendanceEventType).filter((value) => value !== AttendanceEventType.UNKNOWN)),
    body('timeText').optional().isString(),
    body('note').optional().isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const reviewId = String(req.params.id);
      const reviewItem = await prisma.aiReviewQueue.findUnique({
        where: { id: reviewId },
        include: { telegramMessage: { include: { employee: true } } },
      });

      if (!reviewItem) throw new NotFoundError('Review item', reviewId);
      if (reviewItem.status !== ReviewStatus.PENDING) {
        throw new ConflictError('Review item has already been processed');
      }

      const { eventType, timeText, note } = req.body;
      const employee = reviewItem.telegramMessage.employee;

      if (!employee) throw new ConflictError('Link this Telegram sender to an employee before approving');

      // Build corrected AI result for ingestion
      const correctedAiResult = {
        ...(reviewItem.aiResponseJson as any),
        isAttendanceMessage: true,
        eventType,
        timeText: timeText ?? (reviewItem.aiResponseJson as any).timeText,
        confidence: 1.0,
        reasoning: `Manually approved by admin: ${req.user!.email}`,
      };

      await ingestion.ingestFromAiResult({
        employee,
        telegramMessageId: reviewItem.telegramMessageId,
        aiResult: correctedAiResult,
        messageDate: reviewItem.telegramMessage.messageDate,
      });

      const createdEvent = await prisma.attendanceEvent.findFirst({
        where: { telegramMessageId: reviewItem.telegramMessageId, isDeleted: false },
      });
      if (createdEvent) {
        await prisma.attendanceEventAudit.create({
          data: {
            eventId: createdEvent.id,
            changedBy: req.user!.userId,
            changeNote: note ?? 'Approved from AI review queue',
            beforeJson: {},
            afterJson: createdEvent as any,
          },
        });
      }

      await prisma.aiReviewQueue.update({
        where: { id: reviewId },
        data: {
          status: ReviewStatus.APPROVED,
          reviewedById: req.user!.userId,
          reviewNote: note,
          reviewedAt: new Date(),
        },
      });

      sendSuccess(res, { message: 'Review item approved and ingested' });
    } catch (err) {
      next(err);
    }
  }
);

// POST /admin-review/:id/reject
router.post(
  '/:id/reject',
  authenticate,
  requireManager,
  [param('id').notEmpty(), body('note').optional().isString()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const reviewId = String(req.params.id);
      const reviewItem = await prisma.aiReviewQueue.findUnique({ where: { id: reviewId } });
      if (!reviewItem) throw new NotFoundError('Review item', reviewId);

      await prisma.aiReviewQueue.update({
        where: { id: reviewId },
        data: {
          status: ReviewStatus.REJECTED,
          reviewedById: req.user!.userId,
          reviewNote: req.body.note,
          reviewedAt: new Date(),
        },
      });

      sendSuccess(res, { message: 'Review item rejected' });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
