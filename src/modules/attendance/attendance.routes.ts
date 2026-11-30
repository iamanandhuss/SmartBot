import { Router, Request, Response, NextFunction } from 'express';
import { query, param, body } from 'express-validator';
import { prisma } from '../../config/database';
import { authenticate, requireManager } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { sendSuccess, sendPaginated } from '../../utils/response.utils';
import { NotFoundError } from '../../middleware/error.middleware';
import { AttendanceCalculationService } from './attendance-calculation.service';
import { toDateOnly, toISODateString, getDateRange } from '../../utils/date.utils';
import { AttendanceEventType, RegularizationStatus } from '../../types/prisma-shim';
import { getTelegramBotService } from '../telegram/telegram.service';

const router = Router();
const calculator = new AttendanceCalculationService();

// GET /attendance/daily?date=YYYY-MM-DD
router.get(
  '/daily',
  authenticate,
  [query('date').optional().isISO8601().toDate()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const date = req.query.date ? new Date(req.query.date as string) : new Date();
      const normalizedDate = toDateOnly(date);
      await calculator.ensureDailyRecords(normalizedDate);

      const isViewer = req.user?.role === 'VIEWER';
      const where: any = { date: normalizedDate, employee: { isActive: true } };
      if (isViewer && req.user?.employeeId) {
        where.employeeId = req.user.employeeId;
      }

      const records = await prisma.attendanceRecord.findMany({
        where,
        include: {
          employee: {
            select: { id: true, name: true, employeeCode: true, department: true },
          },
        },
        orderBy: { employee: { name: 'asc' } },
      });

      sendSuccess(res, records);
    } catch (err) {
      next(err);
    }
  }
);

// GET /attendance/employee/:employeeId?startDate=&endDate=
router.get(
  '/employee/:employeeId',
  authenticate,
  [
    param('employeeId').notEmpty(),
    query('startDate').optional().isISO8601(),
    query('endDate').optional().isISO8601(),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { employeeId } = req.params;
      const isViewer = req.user?.role === 'VIEWER';
      const targetEmployeeId = (isViewer && req.user?.employeeId)
        ? req.user.employeeId
        : employeeId;

      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 30);
      const skip = (page - 1) * limit;

      const where: any = { employeeId: targetEmployeeId };
      if (req.query.startDate) where.date = { gte: new Date(req.query.startDate as string) };
      if (req.query.endDate) {
        where.date = { ...(where.date ?? {}), lte: new Date(req.query.endDate as string) };
      }

      const [records, total] = await Promise.all([
        prisma.attendanceRecord.findMany({
          where,
          include: {
            leavePermissions: true,
            employee: { select: { id: true, name: true, employeeCode: true } },
          },
          orderBy: { date: 'desc' },
          skip,
          take: limit,
        }),
        prisma.attendanceRecord.count({ where }),
      ]);

      sendPaginated(res, records, total, page, limit);
    } catch (err) {
      next(err);
    }
  }
);

// GET /attendance/summary?date=YYYY-MM-DD  — dashboard summary stats
router.get(
  '/summary',
  authenticate,
  [query('date').optional().isISO8601()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const date = req.query.date ? new Date(req.query.date as string) : new Date();
      const normalizedDate = toDateOnly(date);
      await calculator.ensureDailyRecords(normalizedDate);

      const [
        totalActive,
        records,
        reviewPending,
      ] = await Promise.all([
        prisma.employee.count({ where: { isActive: true } }),
        prisma.attendanceRecord.findMany({ where: { date: normalizedDate, employee: { isActive: true } } }),
        prisma.aiReviewQueue.count({ where: { status: 'PENDING' } }),
      ]);

      const summary = {
        date: toISODateString(normalizedDate),
        totalEmployees: totalActive,
        present: records.filter((r) => r.status === 'PRESENT').length,
        absent: records.filter((r) => r.status === 'ABSENT').length,
        onLeave: records.filter((r) => r.status === 'LEAVE').length,
        onPermission: records.filter((r) => r.status === 'PERMISSION').length,
        pending: records.filter((r) => r.status === 'PENDING').length,
        lateArrivals: records.filter((r) => r.lateMinutes > 0).length,
        earlyDepartures: records.filter((r) => r.earlyDepartureMinutes > 0).length,
        overtime: records.filter((r) => r.overtimeMinutes > 0).length,
        missingIn: records.filter((r) => r.hasMissingIn).length,
        missingOut: records.filter((r) => r.hasMissingOut).length,
        reviewQueuePending: reviewPending,
      };

      sendSuccess(res, summary);
    } catch (err) {
      next(err);
    }
  }
);

// POST /attendance/recalculate  — admin trigger
router.post(
  '/recalculate',
  authenticate,
  requireManager,
  [
    body('startDate').isISO8601(),
    body('endDate').isISO8601(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { startDate, endDate } = req.body;
      await calculator.recalculateRange(new Date(startDate), new Date(endDate));
      sendSuccess(res, { message: 'Recalculation complete' });
    } catch (err) {
      next(err);
    }
  }
);

// POST /attendance/finalize-absences — mark absent at day end
router.post(
  '/finalize-absences',
  authenticate,
  requireManager,
  [body('date').optional().isISO8601()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const date = req.body.date ? new Date(req.body.date) : new Date();
      await calculator.finalizeAbsences(date);
      sendSuccess(res, { message: `Absences finalized for ${toISODateString(date)}` });
    } catch (err) {
      next(err);
    }
  }
);

// GET /attendance/events/:employeeId?date=
router.get(
  '/events/:employeeId',
  authenticate,
  [param('employeeId').notEmpty(), query('date').optional().isISO8601()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const isViewer = req.user?.role === 'VIEWER';
      const targetEmployeeId = (isViewer && req.user?.employeeId)
        ? req.user.employeeId
        : req.params.employeeId;

      const where: any = {
        employeeId: targetEmployeeId,
        isDeleted: false,
      };
      if (req.query.date) {
        where.eventDate = toDateOnly(new Date(req.query.date as string));
      }

      const events = await prisma.attendanceEvent.findMany({
        where,
        include: {
          telegramMessage: { select: { text: true, messageDate: true, username: true } },
        },
        orderBy: { eventTime: 'asc' },
      });

      sendSuccess(res, events);
    } catch (err) {
      next(err);
    }
  }
);

// GET /attendance/all-events?date=&employeeId=
router.get(
  '/all-events',
  authenticate,
  [
    query('date').optional().isISO8601(),
    query('employeeId').optional().isString(),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 50);
      const skip = (page - 1) * limit;

      const isViewer = req.user?.role === 'VIEWER';
      const where: any = { isDeleted: false };
      if (isViewer && req.user?.employeeId) {
        where.employeeId = req.user.employeeId;
      } else {
        if (req.query.date) {
          where.eventDate = toDateOnly(new Date(req.query.date as string));
        }
        if (req.query.employeeId) {
          where.employeeId = req.query.employeeId as string;
        }
      }

      const [events, total] = await Promise.all([
        prisma.attendanceEvent.findMany({
          where,
          include: {
            employee: { select: { id: true, name: true, employeeCode: true, department: true } },
            telegramMessage: { select: { text: true, messageDate: true, username: true } },
          },
          orderBy: { eventTime: 'desc' },
          skip,
          take: limit,
        }),
        prisma.attendanceEvent.count({ where }),
      ]);

      sendPaginated(res, events, total, page, limit);
    } catch (err) {
      next(err);
    }
  }
);

// GET /attendance/leaves?date=&employeeId=&status=
router.get(
  '/leaves',
  authenticate,
  [
    query('date').optional().isISO8601(),
    query('employeeId').optional().isString(),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 50);
      const skip = (page - 1) * limit;

      const isViewer = req.user?.role === 'VIEWER';
      const where: any = {};
      if (isViewer && req.user?.employeeId) {
        where.employeeId = req.user.employeeId;
      } else {
        if (req.query.date) {
          where.date = toDateOnly(new Date(req.query.date as string));
        }
        if (req.query.employeeId) {
          where.employeeId = req.query.employeeId as string;
        }
      }

      const [leaves, total] = await Promise.all([
        prisma.leavePermission.findMany({
          where,
          include: {
            employee: { select: { id: true, name: true, employeeCode: true, department: true } },
          },
          orderBy: { date: 'desc' },
          skip,
          take: limit,
        }),
        prisma.leavePermission.count({ where }),
      ]);

      sendPaginated(res, leaves, total, page, limit);
    } catch (err) {
      next(err);
    }
  }
);

// GET /attendance/telegram-messages?page=&limit=
router.get(
  '/telegram-messages',
  authenticate,
  [
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 50);
      const skip = (page - 1) * limit;

      const [messages, total] = await Promise.all([
        prisma.telegramMessage.findMany({
          include: {
            employee: { select: { id: true, name: true, employeeCode: true } },
          },
          orderBy: { messageDate: 'desc' },
          skip,
          take: limit,
        }),
        prisma.telegramMessage.count(),
      ]);

      sendPaginated(res, messages, total, page, limit);
    } catch (err) {
      next(err);
    }
  }
);

// ─── Live Presence Status ───────────────────────────────────────────────────
// GET /attendance/live-presence
router.get(
  '/live-presence',
  authenticate,
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const today = toDateOnly(new Date());
      await calculator.ensureDailyRecords(today);

      const [employees, records, latestEvents] = await Promise.all([
        prisma.employee.findMany({
          where: { isActive: true },
          select: { id: true, name: true, employeeCode: true, department: true, position: true },
          orderBy: { name: 'asc' },
        }),
        prisma.attendanceRecord.findMany({
          where: { date: today },
        }),
        prisma.attendanceEvent.findMany({
          where: { eventDate: today, isDeleted: false },
          orderBy: { eventTime: 'desc' },
        }),
      ]);

      const recordMap = new Map(records.map((r) => [r.employeeId, r]));

      // Latest event map per employee
      const lastEventMap = new Map<string, (typeof latestEvents)[0]>();
      for (const ev of latestEvents) {
        if (!lastEventMap.has(ev.employeeId)) {
          lastEventMap.set(ev.employeeId, ev);
        }
      }

      const presenceList = employees.map((emp) => {
        const rec = recordMap.get(emp.id);
        const lastEv = lastEventMap.get(emp.id);

        let presenceStatus: 'WORKING_NOW' | 'ON_BREAK' | 'DAY_COMPLETED' | 'ON_LEAVE' | 'NOT_IN_YET' = 'NOT_IN_YET';

        if (rec?.status === 'LEAVE' || rec?.status === 'PERMISSION') {
          presenceStatus = 'ON_LEAVE';
        } else if (lastEv?.eventType === AttendanceEventType.BREAK_START) {
          presenceStatus = 'ON_BREAK';
        } else if (rec?.firstCheckIn && rec?.lastCheckOut) {
          presenceStatus = 'DAY_COMPLETED';
        } else if (rec?.firstCheckIn && !rec?.lastCheckOut) {
          presenceStatus = 'WORKING_NOW';
        }

        return {
          employee: emp,
          presenceStatus,
          status: rec?.status || 'PENDING',
          firstCheckIn: rec?.firstCheckIn || null,
          lastCheckOut: rec?.lastCheckOut || null,
          workingMinutes: rec?.workingMinutes || 0,
          lateMinutes: rec?.lateMinutes || 0,
          lastActivity: lastEv?.eventTime || null,
          lastEventType: lastEv?.eventType || null,
        };
      });

      sendSuccess(res, presenceList);
    } catch (err) {
      next(err);
    }
  }
);

// ─── Punctuality & Streaks ──────────────────────────────────────────────────
// GET /attendance/punctuality-stats?employeeId=
router.get(
  '/punctuality-stats',
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const isViewer = req.user?.role === 'VIEWER';
      const targetEmpId = (isViewer && req.user?.employeeId)
        ? req.user.employeeId
        : ((req.query.employeeId as string) || req.user?.employeeId);

      if (!targetEmpId) {
        throw new NotFoundError('Employee not specified or linked');
      }

      const now = new Date();
      const currentYear = now.getFullYear();
      const currentMonth = now.getMonth();
      const startOfMonth = new Date(Date.UTC(currentYear, currentMonth, 1));
      const endOfMonth = new Date(Date.UTC(currentYear, currentMonth + 1, 0));

      const [monthRecords, allRecentRecords] = await Promise.all([
        prisma.attendanceRecord.findMany({
          where: { employeeId: targetEmpId, date: { gte: startOfMonth, lte: endOfMonth } },
          orderBy: { date: 'asc' },
        }),
        prisma.attendanceRecord.findMany({
          where: { employeeId: targetEmpId, date: { lte: toDateOnly(now) } },
          orderBy: { date: 'desc' },
          take: 60,
        }),
      ]);

      // Calculate streak: consecutive workdays present without late minutes
      let currentStreak = 0;
      for (const rec of allRecentRecords) {
        if (rec.status === 'WEEKEND' || rec.status === 'HOLIDAY') continue;
        if (rec.status === 'PRESENT' && rec.lateMinutes === 0) {
          currentStreak++;
        } else {
          break;
        }
      }

      const presentRecords = monthRecords.filter((r) => r.status === 'PRESENT');
      const onTimeRecords = presentRecords.filter((r) => r.lateMinutes === 0);
      const onTimePercent = presentRecords.length > 0
        ? Math.round((onTimeRecords.length / presentRecords.length) * 100)
        : 100;

      const totalOvertime = monthRecords.reduce((sum, r) => sum + r.overtimeMinutes, 0);
      const totalLateMinutes = monthRecords.reduce((sum, r) => sum + r.lateMinutes, 0);

      sendSuccess(res, {
        employeeId: targetEmpId,
        currentStreak,
        onTimePercent,
        presentDays: presentRecords.length,
        onTimeDays: onTimeRecords.length,
        totalLateDays: presentRecords.length - onTimeRecords.length,
        totalLateMinutes,
        totalOvertimeMinutes: totalOvertime,
      });
    } catch (err) {
      next(err);
    }
  }
);

// ─── Attendance Regularization ──────────────────────────────────────────────
// POST /attendance/regularize
router.post(
  '/regularize',
  authenticate,
  [
    body('date').isISO8601().withMessage('Valid date required (YYYY-MM-DD)'),
    body('requestedIn').optional().matches(/^([01]\d|2[0-3]):[0-5]\d$/).withMessage('HH:MM format required'),
    body('requestedOut').optional().matches(/^([01]\d|2[0-3]):[0-5]\d$/).withMessage('HH:MM format required'),
    body('reason').trim().notEmpty().withMessage('Reason is required'),
    body('employeeId').optional().isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const isViewer = req.user?.role === 'VIEWER';
      const employeeId = (isViewer && req.user?.employeeId)
        ? req.user.employeeId
        : (req.body.employeeId || req.user?.employeeId);

      if (!employeeId) {
        throw new NotFoundError('Employee not linked');
      }

      const employee = await prisma.employee.findUnique({
        where: { id: employeeId },
      });
      if (!employee) throw new NotFoundError('Employee', employeeId);

      const targetDate = toDateOnly(new Date(req.body.date));

      let reqIn: Date | null = null;
      if (req.body.requestedIn) {
        const [h, m] = req.body.requestedIn.split(':').map(Number);
        reqIn = new Date(targetDate);
        reqIn.setUTCHours(h, m, 0, 0);
      }

      let reqOut: Date | null = null;
      if (req.body.requestedOut) {
        const [h, m] = req.body.requestedOut.split(':').map(Number);
        reqOut = new Date(targetDate);
        reqOut.setUTCHours(h, m, 0, 0);
      }

      const regularization = await prisma.regularizationRequest.create({
        data: {
          employeeId,
          date: targetDate,
          requestedIn: reqIn,
          requestedOut: reqOut,
          reason: req.body.reason,
          status: RegularizationStatus.PENDING,
        },
      });

      // Dispatch 1-click notification to admins via Telegram
      const botService = getTelegramBotService();
      const inTimeStr = req.body.requestedIn || '—';
      const outTimeStr = req.body.requestedOut || null;
      void botService.notifyAdminsForRegularization(
        regularization.id,
        employee,
        toISODateString(targetDate),
        inTimeStr,
        outTimeStr,
        req.body.reason
      );

      sendSuccess(res, regularization, 201);
    } catch (err) {
      next(err);
    }
  }
);

// GET /attendance/regularizations
router.get(
  '/regularizations',
  authenticate,
  [
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
    query('status').optional().isIn(['PENDING', 'APPROVED', 'REJECTED']),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 50);
      const skip = (page - 1) * limit;

      const isViewer = req.user?.role === 'VIEWER';
      const where: any = {};
      if (isViewer && req.user?.employeeId) {
        where.employeeId = req.user.employeeId;
      }
      if (req.query.status) {
        where.status = req.query.status as any;
      }

      const [requests, total] = await Promise.all([
        prisma.regularizationRequest.findMany({
          where,
          include: {
            employee: { select: { id: true, name: true, employeeCode: true, department: true } },
          },
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
        }),
        prisma.regularizationRequest.count({ where }),
      ]);

      sendPaginated(res, requests, total, page, limit);
    } catch (err) {
      next(err);
    }
  }
);

// POST /attendance/regularize/:id/review
router.post(
  '/regularize/:id/review',
  authenticate,
  requireManager,
  [
    param('id').notEmpty(),
    body('action').isIn(['APPROVE', 'REJECT']).withMessage('Action must be APPROVE or REJECT'),
    body('note').optional().isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      const { action, note } = req.body;

      const reg = await prisma.regularizationRequest.findUnique({
        where: { id },
        include: { employee: true },
      });
      if (!reg) throw new NotFoundError('RegularizationRequest', id);

      const status = action === 'APPROVE' ? RegularizationStatus.APPROVED : RegularizationStatus.REJECTED;

      const updated = await prisma.regularizationRequest.update({
        where: { id },
        data: {
          status,
          reviewedBy: req.user?.email || 'Admin',
          reviewedAt: new Date(),
          reviewNote: note || undefined,
        },
      });

      if (action === 'APPROVE') {
        if (reg.requestedIn) {
          await prisma.attendanceEvent.create({
            data: {
              employeeId: reg.employeeId,
              eventType: AttendanceEventType.CHECK_IN,
              eventTime: reg.requestedIn,
              eventDate: reg.date,
              isManual: true,
              note: `Regularized by ${req.user?.email}: ${reg.reason}`,
            },
          });
        }
        if (reg.requestedOut) {
          await prisma.attendanceEvent.create({
            data: {
              employeeId: reg.employeeId,
              eventType: AttendanceEventType.CHECK_OUT,
              eventTime: reg.requestedOut,
              eventDate: reg.date,
              isManual: true,
              note: `Regularized by ${req.user?.email}: ${reg.reason}`,
            },
          });
        }
        await calculator.calculateDailyRecord(reg.employeeId, reg.date);

        // Notify employee on Telegram
        if (reg.employee.telegramId) {
          const bot = getTelegramBotService().getBotInstance();
          await bot.telegram.sendMessage(
            reg.employee.telegramId,
            `🎉 *Regularization Approved!*\n\n` +
            `Your attendance regularization for *${toISODateString(reg.date)}* has been *APPROVED* by management. Your records have been updated!`,
            { parse_mode: 'Markdown' }
          ).catch(() => {});
        }
      }

      sendSuccess(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
