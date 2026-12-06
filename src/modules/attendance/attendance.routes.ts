import { Router, Request, Response, NextFunction } from 'express';
import { query, param, body } from 'express-validator';
import { prisma } from '../../config/database';
import { authenticate, requireManager } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { sendSuccess, sendPaginated } from '../../utils/response.utils';
import { NotFoundError } from '../../middleware/error.middleware';
import { AttendanceCalculationService } from './attendance-calculation.service';
import { PreallocatedLeaveService, parseYmdToDateOnly } from './preallocated-leave.service';
import { AttendanceEditService } from './attendance-edit.service';
import { computeEndpointAttendanceMetrics } from './attendance-metrics';
import { toBusinessWallClockDate, toDateOnly, toISODateString, getDateRange } from '../../utils/date.utils';
import { AttendanceEventType, LeaveType, RegularizationStatus, ReviewStatus } from '../../types/prisma-shim';
import { getTelegramBotService } from '../telegram/telegram.service';

type PresenceState = 'WORKING_NOW' | 'ON_BREAK' | 'DAY_COMPLETED' | 'ON_LEAVE' | 'NOT_IN_YET';

function computePresenceStatus(
  rec?: { status?: string; firstCheckIn?: Date | null; lastCheckOut?: Date | null } | null,
  lastEv?: { eventType?: string } | null
): PresenceState {
  if (rec?.status === 'LEAVE' || rec?.status === 'PERMISSION') {
    return 'ON_LEAVE';
  }
  if (lastEv?.eventType === AttendanceEventType.BREAK_START) {
    return 'ON_BREAK';
  }
  if (lastEv?.eventType === AttendanceEventType.CHECK_IN || lastEv?.eventType === AttendanceEventType.BREAK_END) {
    return 'WORKING_NOW';
  }
  if (rec?.firstCheckIn && rec?.lastCheckOut) {
    return 'DAY_COMPLETED';
  }
  if (rec?.firstCheckIn && !rec?.lastCheckOut) {
    return 'WORKING_NOW';
  }
  return 'NOT_IN_YET';
}

async function computePunctualityStats(employeeId: string) {
  const now = new Date();
  const wallNow = toBusinessWallClockDate(now);
  const currentYear = wallNow.getUTCFullYear();
  const currentMonth = wallNow.getUTCMonth();
  const startOfMonth = new Date(Date.UTC(currentYear, currentMonth, 1));
  const endOfMonth = new Date(Date.UTC(currentYear, currentMonth + 1, 0));

  const [monthRecords, allRecentRecords] = await Promise.all([
    prisma.attendanceRecord.findMany({
      where: { employeeId, date: { gte: startOfMonth, lte: endOfMonth } },
      orderBy: { date: 'asc' },
    }),
    prisma.attendanceRecord.findMany({
      where: { employeeId, date: { lte: toDateOnly(now) } },
      orderBy: { date: 'desc' },
      take: 60,
    }),
  ]);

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

  return {
    employeeId,
    currentStreak,
    onTimePercent,
    presentDays: presentRecords.length,
    onTimeDays: onTimeRecords.length,
    totalLateDays: presentRecords.length - onTimeRecords.length,
    totalLateMinutes: monthRecords.reduce((sum, r) => sum + r.lateMinutes, 0),
    totalOvertimeMinutes: monthRecords.reduce((sum, r) => sum + r.overtimeMinutes, 0),
  };
}

const router = Router();
const calculator = new AttendanceCalculationService();
const preallocatedLeaveService = new PreallocatedLeaveService();
const attendanceEditService = new AttendanceEditService();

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
            select: {
              id: true,
              name: true,
              employeeCode: true,
              department: true,
              workSchedules: {
                select: {
                  weekday: true,
                  isWorkday: true,
                  scheduledInTime: true,
                  scheduledOutTime: true,
                  isOvernightShift: true,
                  graceMinutes: true,
                },
              },
            },
          },
        },
        orderBy: { employee: { name: 'asc' } },
      });

      const enriched = records.map((r) => {
        const { workSchedules, ...empMeta } = r.employee;
        const metrics = computeEndpointAttendanceMetrics(r, workSchedules);
        return {
          ...r,
          employee: empMeta,
          ...metrics,
        };
      });

      sendSuccess(res, enriched);
    } catch (err) {
      next(err);
    }
  }
);

// GET /attendance/employee/:employeeId?startDate=&endDate=&page=&limit=&includeFuture=
router.get(
  '/employee/:employeeId',
  authenticate,
  [
    param('employeeId').notEmpty(),
    query('startDate').optional().isISO8601(),
    query('endDate').optional().isISO8601(),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
    query('includeFuture').optional().isBoolean(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const employeeId = String(req.params.employeeId);
      const isViewer = req.user?.role === 'VIEWER';
      const targetEmployeeId = (isViewer && req.user?.employeeId)
        ? req.user.employeeId
        : employeeId;

      const page = Number(req.query.page ?? 1);
      const limit = Number(req.query.limit ?? 15);
      const skip = (page - 1) * limit;

      const today = toDateOnly(new Date());
      await calculator.ensureDailyRecords(today);

      const includeFuture = req.query.includeFuture === 'true';
      const parsedStart = req.query.startDate
        ? parseYmdToDateOnly(String(req.query.startDate))
        : undefined;
      const parsedEnd = req.query.endDate
        ? parseYmdToDateOnly(String(req.query.endDate))
        : undefined;

      const effectiveEnd = includeFuture
        ? parsedEnd
        : parsedEnd && parsedEnd < today
        ? parsedEnd
        : today;

      const where: any = { employeeId: targetEmployeeId };
      if (parsedStart || effectiveEnd) {
        where.date = {
          ...(parsedStart ? { gte: parsedStart } : {}),
          ...(effectiveEnd ? { lte: effectiveEnd } : {}),
        };
      }

      const [records, total, schedules] = await Promise.all([
        prisma.attendanceRecord.findMany({
          where,
          include: {
            leavePermissions: true,
            employee: { select: { id: true, name: true, employeeCode: true, department: true } },
          },
          orderBy: { date: 'desc' },
          skip,
          take: limit,
        }),
        prisma.attendanceRecord.count({ where }),
        prisma.workSchedule.findMany({
          where: { employeeId: targetEmployeeId },
          select: {
            weekday: true,
            isWorkday: true,
            scheduledInTime: true,
            scheduledOutTime: true,
            isOvernightShift: true,
            graceMinutes: true,
          },
        }),
      ]);

      const enriched = records.map((r) => ({
        ...r,
        ...computeEndpointAttendanceMetrics(r, schedules),
      }));

      sendPaginated(res, enriched, total, page, limit);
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
        const presenceStatus = computePresenceStatus(rec, lastEv);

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

      const stats = await computePunctualityStats(targetEmpId);
      sendSuccess(res, stats);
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

// ─── Phone UI Aggregated Home Payload ───────────────────────────────────────
// GET /attendance/mobile-home?employeeId=
router.get(
  '/mobile-home',
  authenticate,
  [query('employeeId').optional().isString()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const isViewer = req.user?.role === 'VIEWER';
      let targetEmpId = (isViewer && req.user?.employeeId)
        ? req.user.employeeId
        : ((req.query.employeeId as string) || req.user?.employeeId);

      if (!targetEmpId && !isViewer) {
        const firstEmp = await prisma.employee.findFirst({
          where: { isActive: true },
          orderBy: { name: 'asc' },
          select: { id: true },
        });
        targetEmpId = firstEmp?.id;
      }

      if (!targetEmpId) {
        throw new NotFoundError('Employee not specified or linked');
      }

      const now = new Date();
      const today = toDateOnly(now);
      const wallNow = toBusinessWallClockDate(now);
      await calculator.ensureDailyRecords(today);

      const [
        employee,
        todayRecord,
        todayEvents,
        recentRecords,
        punctuality,
        pendingRegularizationsCount,
        pendingLeavesCount,
        upcomingPreallocatedLeaves,
      ] = await Promise.all([
        prisma.employee.findUnique({
          where: { id: targetEmpId },
          select: {
            id: true,
            name: true,
            employeeCode: true,
            telegramId: true,
            telegramUsername: true,
            department: true,
            position: true,
            annualLeaveQuota: true,
            workSchedules: { orderBy: { weekday: 'asc' } },
          },
        }),
        prisma.attendanceRecord.findUnique({
          where: { employeeId_date: { employeeId: targetEmpId, date: today } },
        }),
        prisma.attendanceEvent.findMany({
          where: { employeeId: targetEmpId, eventDate: today, isDeleted: false },
          orderBy: { eventTime: 'desc' },
        }),
        prisma.attendanceRecord.findMany({
          where: { employeeId: targetEmpId, date: { lte: today } },
          orderBy: { date: 'desc' },
          take: 7,
        }),
        computePunctualityStats(targetEmpId),
        prisma.regularizationRequest.count({
          where: {
            ...(isViewer ? { employeeId: targetEmpId } : {}),
            status: RegularizationStatus.PENDING,
          },
        }),
        prisma.leavePermission.count({
          where: {
            ...(isViewer ? { employeeId: targetEmpId } : {}),
            status: ReviewStatus.PENDING,
          },
        }),
        prisma.leavePermission.findMany({
          where: {
            employeeId: targetEmpId,
            isPreallocated: true,
            status: { in: [ReviewStatus.APPROVED, ReviewStatus.AUTO_APPROVED] },
            date: { gte: today },
          },
          orderBy: { date: 'asc' },
          take: 5,
        }),
      ]);

      if (!employee) throw new NotFoundError('Employee', targetEmpId);

      const lastEv = todayEvents[0] || null;
      const presenceStatus = computePresenceStatus(todayRecord, lastEv);
      const enrichedRecent = recentRecords.map((r) => ({
        ...r,
        ...computeEndpointAttendanceMetrics(r, employee.workSchedules),
      }));

      sendSuccess(res, {
        todayDate: toISODateString(today),
        serverTime: wallNow.toISOString(),
        employee,
        todayRecord: todayRecord
          ? { ...todayRecord, ...computeEndpointAttendanceMetrics(todayRecord, employee.workSchedules) }
          : null,
        presenceStatus,
        todayEvents,
        recentRecords: enrichedRecent,
        punctuality,
        pendingRegularizationsCount,
        pendingLeavesCount,
        upcomingPreallocatedLeaves,
      });
    } catch (err) {
      next(err);
    }
  }
);

// ─── Phone UI 1-Tap Quick Punch (IN / OUT / BREAK) ─────────────────────────
// POST /attendance/punch
router.post(
  '/punch',
  authenticate,
  [
    body('eventType')
      .isIn(['CHECK_IN', 'CHECK_OUT', 'BREAK_START', 'BREAK_END'])
      .withMessage('eventType must be CHECK_IN, CHECK_OUT, BREAK_START, or BREAK_END'),
    body('latitude').optional().isFloat({ min: -90, max: 90 }),
    body('longitude').optional().isFloat({ min: -180, max: 180 }),
    body('locationName').optional().isString().trim(),
    body('note').optional().isString().trim(),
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

      const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
      if (!employee) throw new NotFoundError('Employee', employeeId);

      const now = new Date();
      const eventDate = toDateOnly(now);
      const wallClockTime = toBusinessWallClockDate(now);

      const hasCoords = typeof req.body.latitude === 'number' && typeof req.body.longitude === 'number';
      const noteText =
        req.body.note ||
        (hasCoords
          ? `Phone Web Punch (${Number(req.body.latitude).toFixed(5)}, ${Number(req.body.longitude).toFixed(5)})`
          : 'Recorded via Phone Web UI');

      const event = await prisma.attendanceEvent.create({
        data: {
          employeeId,
          eventType: req.body.eventType as AttendanceEventType,
          eventTime: wallClockTime,
          eventDate,
          latitude: hasCoords ? Number(req.body.latitude) : undefined,
          longitude: hasCoords ? Number(req.body.longitude) : undefined,
          locationName: req.body.locationName || undefined,
          isManual: false,
          note: noteText,
        },
      });

      await calculator.calculateDailyRecord(employeeId, eventDate);

      const todayRecord = await prisma.attendanceRecord.findUnique({
        where: { employeeId_date: { employeeId, date: eventDate } },
      });

      const presenceStatus = computePresenceStatus(todayRecord, event);

      sendSuccess(
        res,
        {
          event,
          todayRecord,
          presenceStatus,
        },
        201
      );
    } catch (err) {
      next(err);
    }
  }
);

// ─── Phone UI Self-Service Leave / Permission Request ───────────────────────
// POST /attendance/leave-request
router.post(
  '/leave-request',
  authenticate,
  [
    body('date').isISO8601().withMessage('Valid date required (YYYY-MM-DD)'),
    body('type')
      .isIn([
        'ANNUAL_LEAVE',
        'SICK_LEAVE',
        'EMERGENCY_LEAVE',
        'UNPAID_LEAVE',
        'COMPENSATORY_LEAVE',
        'MATERNITY_LEAVE',
        'PATERNITY_LEAVE',
        'OTHER',
      ])
      .withMessage('Valid LeaveType is required'),
    body('isFullDay').optional().isBoolean(),
    body('startTime').optional().matches(/^([01]\d|2[0-3]):[0-5]\d$/),
    body('endTime').optional().matches(/^([01]\d|2[0-3]):[0-5]\d$/),
    body('description').trim().notEmpty().withMessage('Reason is required'),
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

      const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
      if (!employee) throw new NotFoundError('Employee', employeeId);

      const targetDate = toDateOnly(new Date(req.body.date));
      const isFullDay = req.body.isFullDay !== false;

      const leave = await prisma.leavePermission.create({
        data: {
          employeeId,
          date: targetDate,
          type: req.body.type as LeaveType,
          description: req.body.description,
          isFullDay,
          startTime: isFullDay ? null : (req.body.startTime || null),
          endTime: isFullDay ? null : (req.body.endTime || null),
          status: ReviewStatus.PENDING,
        },
        include: {
          employee: { select: { id: true, name: true, employeeCode: true, department: true } },
        },
      });

      // Notify admins on Telegram asynchronously
      try {
        const admins = await prisma.user.findMany({
          where: { role: 'ADMIN', telegramId: { not: null }, isActive: true },
          select: { telegramId: true },
        });
        const bot = getTelegramBotService().getBotInstance();
        const dateStr = toISODateString(targetDate);
        for (const admin of admins) {
          if (!admin.telegramId) continue;
          await bot.telegram
            .sendMessage(
              admin.telegramId,
              `🏖 *New Leave / Permission Request*\n\n` +
              `👤 *Employee:* ${employee.name} (\`${employee.employeeCode}\`)\n` +
              `📅 *Date:* ${dateStr} (${isFullDay ? 'Full Day' : `${req.body.startTime || ''} - ${req.body.endTime || ''}`})\n` +
              `🏷 *Type:* ${String(req.body.type).replace(/_/g, ' ')}\n` +
              `📝 *Reason:* _${req.body.description}_\n\n` +
              `Open the Attendance Dashboard to review and approve.`,
              { parse_mode: 'Markdown' }
            )
            .catch(() => {});
        }
      } catch {
        // Non-blocking notification
      }

      sendSuccess(res, leave, 201);
    } catch (err) {
      next(err);
    }
  }
);

// POST /attendance/leaves/:id/review
router.post(
  '/leaves/:id/review',
  authenticate,
  requireManager,
  [
    param('id').notEmpty(),
    body('action').isIn(['APPROVE', 'REJECT']).withMessage('Action must be APPROVE or REJECT'),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      const { action } = req.body;

      const leave = await prisma.leavePermission.findUnique({
        where: { id },
        include: { employee: true },
      });
      if (!leave) throw new NotFoundError('LeavePermission', id);

      const newStatus = action === 'APPROVE' ? ReviewStatus.APPROVED : ReviewStatus.REJECTED;
      const updated = await prisma.leavePermission.update({
        where: { id },
        data: {
          status: newStatus,
          approvedBy: req.user?.email || 'Admin',
          approvedAt: new Date(),
        },
      });

      await calculator.calculateDailyRecord(leave.employeeId, leave.date);

      if (leave.employee.telegramId) {
        try {
          const bot = getTelegramBotService().getBotInstance();
          await bot.telegram
            .sendMessage(
              leave.employee.telegramId,
              action === 'APPROVE'
                ? `🎉 *Leave Approved!*\nYour request for *${toISODateString(leave.date)}* was approved.`
                : `⚠️ *Leave Rejected*\nYour request for *${toISODateString(leave.date)}* was declined.`,
              { parse_mode: 'Markdown' }
            )
            .catch(() => {});
        } catch {
          // Non-blocking
        }
      }

      sendSuccess(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// ─── User Self-Service Preallocated Leaves ──────────────────────────────────
// GET /attendance/preallocated-leaves?employeeId=&year=
router.get(
  '/preallocated-leaves',
  authenticate,
  [
    query('employeeId').optional().isString(),
    query('year').optional().isInt({ min: 2020, max: 2100 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const isViewer = req.user?.role === 'VIEWER';
      let targetEmpId =
        isViewer && req.user?.employeeId
          ? req.user.employeeId
          : ((req.query.employeeId as string) || req.user?.employeeId);

      if (!targetEmpId && !isViewer) {
        const firstEmp = await prisma.employee.findFirst({
          where: { isActive: true },
          orderBy: { name: 'asc' },
          select: { id: true },
        });
        targetEmpId = firstEmp?.id;
      }

      if (!targetEmpId) {
        throw new NotFoundError('Employee not specified or linked');
      }

      const year = req.query.year
        ? Number(req.query.year)
        : toBusinessWallClockDate(new Date()).getUTCFullYear();

      const result = await preallocatedLeaveService.listForEmployee(targetEmpId, year);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }
);

// POST /attendance/preallocated-leaves
router.post(
  '/preallocated-leaves',
  authenticate,
  [
    body('dates').optional().isArray({ min: 1, max: 31 }),
    body('dates.*').optional().isISO8601(),
    body('startDate').optional().isISO8601(),
    body('endDate').optional().isISO8601(),
    body('type')
      .optional()
      .isIn([
        'ANNUAL_LEAVE',
        'SICK_LEAVE',
        'EMERGENCY_LEAVE',
        'UNPAID_LEAVE',
        'COMPENSATORY_LEAVE',
        'MATERNITY_LEAVE',
        'PATERNITY_LEAVE',
        'OTHER',
      ])
      .withMessage('Valid LeaveType is required'),
    body('description').optional().isString().trim(),
    body('skipNonWorkdays').optional().isBoolean(),
    body('employeeId').optional().isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const isViewer = req.user?.role === 'VIEWER';
      const employeeId =
        isViewer && req.user?.employeeId
          ? req.user.employeeId
          : (req.body.employeeId || req.user?.employeeId);

      if (!employeeId) {
        throw new NotFoundError('Employee not linked');
      }

      const result = await preallocatedLeaveService.createPreallocatedLeaves({
        employeeId,
        dates: req.body.dates,
        startDate: req.body.startDate,
        endDate: req.body.endDate,
        type: (req.body.type as LeaveType) || LeaveType.ANNUAL_LEAVE,
        description: req.body.description,
        skipNonWorkdays: req.body.skipNonWorkdays,
        actorLabel: isViewer ? 'SELF_PREALLOCATED' : (req.user?.email || 'ADMIN_PREALLOCATED'),
        isManager: !isViewer,
      });

      if (result.includesToday) {
        getTelegramBotService()
          .getAlertsService()
          .checkPreallocatedLeaveReminders(new Date())
          .catch(() => {});
      }

      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /attendance/preallocated-leaves/:id
router.delete(
  '/preallocated-leaves/:id',
  authenticate,
  [param('id').notEmpty()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const isManager = req.user?.role === 'ADMIN' || req.user?.role === 'MANAGER';
      const removed = await preallocatedLeaveService.deletePreallocatedLeave({
        id: String(req.params.id),
        requesterEmployeeId: req.user?.employeeId ?? undefined,
        isManager,
      });
      sendSuccess(res, { deletedId: removed.id, date: toISODateString(removed.date) });
    } catch (err) {
      next(err);
    }
  }
);

// ─── Admin Active Strength Calendar ─────────────────────────────────────────
// GET /attendance/strength-calendar?year=&month=&department=
router.get(
  '/strength-calendar',
  authenticate,
  requireManager,
  [
    query('year').optional().isInt({ min: 2020, max: 2100 }),
    query('month').optional().isInt({ min: 1, max: 12 }),
    query('department').optional().isString().trim(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const wallNow = toBusinessWallClockDate(new Date());
      const year = req.query.year ? Number(req.query.year) : wallNow.getUTCFullYear();
      const month = req.query.month ? Number(req.query.month) : wallNow.getUTCMonth() + 1;
      const department = (req.query.department as string | undefined) || undefined;

      const calendar = await preallocatedLeaveService.getMonthlyStrengthCalendar({
        year,
        month,
        department,
      });
      sendSuccess(res, calendar);
    } catch (err) {
      next(err);
    }
  }
);

// ─── Admin / Manager Attendance Editing & Manual Corrections ────────────────
const HHMM_OR_EMPTY_REGEX = /^(([01]\d|2[0-3]):[0-5]\d)?$/;
const ATTENDANCE_STATUS_OPTIONS = [
  'AUTO',
  'PRESENT',
  'ABSENT',
  'LEAVE',
  'PERMISSION',
  'HOLIDAY',
  'WEEKEND',
  'PENDING',
];
const ATTENDANCE_EVENT_TYPES = [
  'CHECK_IN',
  'CHECK_OUT',
  'LEAVE',
  'PERMISSION_EARLY_OUT',
  'PERMISSION_LATE_IN',
  'PERMISSION_ABSENCE',
  'BREAK_START',
  'BREAK_END',
];

// GET /attendance/records/:id — fetch record + granular events for editing
router.get(
  '/records/:id',
  authenticate,
  requireManager,
  [param('id').notEmpty()],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const record = await attendanceEditService.getRecordWithEvents(String(req.params.id));
      sendSuccess(res, record);
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /attendance/records/:id — edit daily check-in/out times, status, and note
router.patch(
  '/records/:id',
  authenticate,
  requireManager,
  [
    param('id').notEmpty(),
    body('checkInTime')
      .optional({ values: 'null' })
      .isString()
      .matches(HHMM_OR_EMPTY_REGEX)
      .withMessage('checkInTime must be HH:MM or empty'),
    body('checkOutTime')
      .optional({ values: 'null' })
      .isString()
      .matches(HHMM_OR_EMPTY_REGEX)
      .withMessage('checkOutTime must be HH:MM or empty'),
    body('status').optional({ values: 'null' }).isIn(ATTENDANCE_STATUS_OPTIONS),
    body('note').optional({ values: 'null' }).isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const updated = await attendanceEditService.updateRecordById(String(req.params.id), {
        checkInTime: req.body.checkInTime,
        checkOutTime: req.body.checkOutTime,
        status: req.body.status,
        note: req.body.note,
        changedBy: req.user?.email || req.user?.userId || 'Admin',
      });
      sendSuccess(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// PUT /attendance/records — edit/create daily attendance record by (employeeId, date)
router.put(
  '/records',
  authenticate,
  requireManager,
  [
    body('employeeId').notEmpty().isString(),
    body('date').isISO8601().withMessage('Valid date required (YYYY-MM-DD)'),
    body('checkInTime')
      .optional({ values: 'null' })
      .isString()
      .matches(HHMM_OR_EMPTY_REGEX)
      .withMessage('checkInTime must be HH:MM or empty'),
    body('checkOutTime')
      .optional({ values: 'null' })
      .isString()
      .matches(HHMM_OR_EMPTY_REGEX)
      .withMessage('checkOutTime must be HH:MM or empty'),
    body('status').optional({ values: 'null' }).isIn(ATTENDANCE_STATUS_OPTIONS),
    body('note').optional({ values: 'null' }).isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const updated = await attendanceEditService.upsertRecordByEmployeeAndDate({
        employeeId: String(req.body.employeeId),
        date: String(req.body.date),
        checkInTime: req.body.checkInTime,
        checkOutTime: req.body.checkOutTime,
        status: req.body.status,
        note: req.body.note,
        changedBy: req.user?.email || req.user?.userId || 'Admin',
      });
      sendSuccess(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// POST /attendance/events — add manual attendance event for an employee/date
router.post(
  '/events',
  authenticate,
  requireManager,
  [
    body('employeeId').notEmpty().isString(),
    body('date').isISO8601().withMessage('Valid date required (YYYY-MM-DD)'),
    body('eventType').isIn(ATTENDANCE_EVENT_TYPES),
    body('time').matches(/^([01]\d|2[0-3]):[0-5]\d$/).withMessage('time must be HH:MM'),
    body('note').optional({ values: 'null' }).isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const created = await attendanceEditService.createManualEvent({
        employeeId: String(req.body.employeeId),
        date: String(req.body.date),
        eventType: req.body.eventType as AttendanceEventType,
        time: String(req.body.time),
        note: req.body.note,
        changedBy: req.user?.email || req.user?.userId || 'Admin',
      });
      sendSuccess(res, created, 201);
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /attendance/events/:id — edit individual parsed/manual attendance event
router.patch(
  '/events/:id',
  authenticate,
  requireManager,
  [
    param('id').notEmpty(),
    body('eventType').optional().isIn(ATTENDANCE_EVENT_TYPES),
    body('time').optional().matches(/^([01]\d|2[0-3]):[0-5]\d$/).withMessage('time must be HH:MM'),
    body('note').optional({ values: 'null' }).isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const updated = await attendanceEditService.updateEvent({
        eventId: String(req.params.id),
        eventType: req.body.eventType as AttendanceEventType | undefined,
        time: req.body.time,
        note: req.body.note,
        changedBy: req.user?.email || req.user?.userId || 'Admin',
      });
      sendSuccess(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /attendance/events/:id — soft-delete event & recalculate daily summary
router.delete(
  '/events/:id',
  authenticate,
  requireManager,
  [
    param('id').notEmpty(),
    query('reason').optional().isString(),
    body('reason').optional({ values: 'null' }).isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const removed = await attendanceEditService.deleteEvent({
        eventId: String(req.params.id),
        reason: (req.body?.reason as string | undefined) || (req.query?.reason as string | undefined),
        changedBy: req.user?.email || req.user?.userId || 'Admin',
      });
      sendSuccess(res, { deletedId: removed.id });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
