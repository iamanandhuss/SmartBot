import { Router, Request, Response, NextFunction } from 'express';
import { query } from 'express-validator';
import excel4node from 'excel4node';
import { prisma } from '../../config/database';
import { authenticate } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { sendSuccess } from '../../utils/response.utils';
import { toDateOnly, toISODateString, formatDuration, getDateRange } from '../../utils/date.utils';
import { ValidationError } from '../../middleware/error.middleware';
import { AttendanceCalculationService } from '../attendance/attendance-calculation.service';

const router = Router();
const calculator = new AttendanceCalculationService();

async function ensureMonthlyRecords(startDate: Date, endDate: Date): Promise<void> {
  await calculator.recalculateRange(startDate, endDate);
  const today = toDateOnly(new Date());
  for (const date of getDateRange(startDate, endDate)) {
    if (date < today) await calculator.finalizeAbsences(date);
  }
}

// GET /reports/monthly?year=2024&month=11
router.get(
  '/monthly',
  authenticate,
  [
    query('year').isInt({ min: 2020, max: 2100 }),
    query('month').isInt({ min: 1, max: 12 }),
    query('employeeId').optional().isString(),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const year = Number(req.query.year);
      const month = Number(req.query.month);
      const startDate = new Date(Date.UTC(year, month - 1, 1));
      const endDate = new Date(Date.UTC(year, month, 0));
      await ensureMonthlyRecords(startDate, endDate);

      const isViewer = req.user?.role === 'VIEWER';
      const where: any = { date: { gte: startDate, lte: endDate } };
      if (isViewer && req.user?.employeeId) {
        where.employeeId = req.user.employeeId;
      } else if (req.query.employeeId) {
        where.employeeId = req.query.employeeId;
      }

      const records = await prisma.attendanceRecord.findMany({
        where,
        include: {
          employee: { select: { id: true, name: true, employeeCode: true, department: true } },
        },
        orderBy: [{ employee: { name: 'asc' } }, { date: 'asc' }],
      });

      // Group by employee
      const byEmployee = records.reduce((acc, r) => {
        const key = r.employeeId;
        if (!acc[key]) {
          acc[key] = {
            employee: r.employee,
            records: [],
            totals: {
              workingMinutes: 0,
              lateMinutes: 0,
              earlyDepartureMinutes: 0,
              overtimeMinutes: 0,
              presentDays: 0,
              absentDays: 0,
              leaveDays: 0,
              permissionDays: 0,
            },
          };
        }
        acc[key].records.push(r);

        const t = acc[key].totals;
        t.workingMinutes += r.workingMinutes ?? 0;
        t.lateMinutes += r.lateMinutes;
        t.earlyDepartureMinutes += r.earlyDepartureMinutes;
        t.overtimeMinutes += r.overtimeMinutes;
        if (r.status === 'PRESENT') t.presentDays++;
        if (r.status === 'ABSENT') t.absentDays++;
        if (r.status === 'LEAVE') t.leaveDays++;
        if (r.status === 'PERMISSION') t.permissionDays++;

        return acc;
      }, {} as Record<string, any>);

      sendSuccess(res, { year, month, employeeSummaries: Object.values(byEmployee) });
    } catch (err) {
      next(err);
    }
  }
);

// GET /reports/export/excel?year=2024&month=11
router.get(
  '/export/excel',
  authenticate,
  [
    query('year').isInt({ min: 2020, max: 2100 }),
    query('month').isInt({ min: 1, max: 12 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const year = Number(req.query.year);
      const month = Number(req.query.month);
      const startDate = new Date(Date.UTC(year, month - 1, 1));
      const endDate = new Date(Date.UTC(year, month, 0));
      await ensureMonthlyRecords(startDate, endDate);

      const records = await prisma.attendanceRecord.findMany({
        where: { date: { gte: startDate, lte: endDate } },
        include: {
          employee: { select: { name: true, employeeCode: true, department: true } },
        },
        orderBy: [{ employee: { name: 'asc' } }, { date: 'asc' }],
      });

      const wb = new excel4node.Workbook();
      const ws = wb.addWorksheet(`Attendance ${year}-${String(month).padStart(2, '0')}`);

      // Header style
      const headerStyle = wb.createStyle({
        font: { bold: true, color: '#FFFFFF' },
        fill: { type: 'pattern', patternType: 'solid', fgColor: '#1E40AF' },
        alignment: { horizontal: 'center' },
      });

      const headers = [
        'Employee Code', 'Employee Name', 'Department', 'Date', 'Status',
        'Check In', 'Check Out', 'Working Hours', 'Late (min)', 'Early Out (min)',
        'Overtime (min)', 'Missing In', 'Missing Out',
      ];

      headers.forEach((h, i) => ws.cell(1, i + 1).string(h).style(headerStyle));

      records.forEach((r, rowIdx) => {
        const row = rowIdx + 2;
        ws.cell(row, 1).string(r.employee.employeeCode);
        ws.cell(row, 2).string(r.employee.name);
        ws.cell(row, 3).string(r.employee.department ?? '');
        ws.cell(row, 4).string(toISODateString(r.date));
        ws.cell(row, 5).string(r.status);
        ws.cell(row, 6).string(r.firstCheckIn ? r.firstCheckIn.toISOString().slice(11, 16) : '');
        ws.cell(row, 7).string(r.lastCheckOut ? r.lastCheckOut.toISOString().slice(11, 16) : '');
        ws.cell(row, 8).string(r.workingMinutes !== null ? formatDuration(r.workingMinutes) : '');
        ws.cell(row, 9).number(r.lateMinutes);
        ws.cell(row, 10).number(r.earlyDepartureMinutes);
        ws.cell(row, 11).number(r.overtimeMinutes);
        ws.cell(row, 12).string(r.hasMissingIn ? 'Yes' : 'No');
        ws.cell(row, 13).string(r.hasMissingOut ? 'Yes' : 'No');
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename=attendance-${year}-${month}.xlsx`);

      wb.write('attendance.xlsx', res);
    } catch (err) {
      next(err);
    }
  }
);

// ─── Payroll Summary Report ─────────────────────────────────────────────────
// GET /reports/payroll?year=2024&month=11
router.get(
  '/payroll',
  authenticate,
  [
    query('year').isInt({ min: 2020, max: 2100 }),
    query('month').isInt({ min: 1, max: 12 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const year = Number(req.query.year);
      const month = Number(req.query.month);
      const startDate = new Date(Date.UTC(year, month - 1, 1));
      const endDate = new Date(Date.UTC(year, month, 0));
      await ensureMonthlyRecords(startDate, endDate);

      const records = await prisma.attendanceRecord.findMany({
        where: { date: { gte: startDate, lte: endDate } },
        include: {
          employee: { select: { id: true, name: true, employeeCode: true, department: true, position: true } },
        },
        orderBy: [{ employee: { name: 'asc' } }, { date: 'asc' }],
      });

      const byEmployee: Record<string, any> = {};
      for (const r of records) {
        const id = r.employeeId;
        if (!byEmployee[id]) {
          byEmployee[id] = {
            employee: r.employee,
            totalDays: 0,
            presentDays: 0,
            absentDays: 0,
            leaveDays: 0,
            permissionDays: 0,
            workingMinutes: 0,
            scheduledMinutes: 0,
            overtimeMinutes: 0,
            lateMinutes: 0,
            lateCount: 0,
          };
        }

        const e = byEmployee[id];
        e.totalDays++;
        if (r.status === 'PRESENT') e.presentDays++;
        else if (r.status === 'ABSENT') e.absentDays++;
        else if (r.status === 'LEAVE') e.leaveDays++;
        else if (r.status === 'PERMISSION') e.permissionDays++;

        e.workingMinutes += r.workingMinutes || 0;
        e.scheduledMinutes += r.scheduledMinutes || 0;
        e.overtimeMinutes += r.overtimeMinutes || 0;
        e.lateMinutes += r.lateMinutes || 0;
        if (r.lateMinutes > 0) e.lateCount++;
      }

      const summaries = Object.values(byEmployee).map((e: any) => {
        const workingHours = Number((e.workingMinutes / 60).toFixed(2));
        const overtimeHours = Number((e.overtimeMinutes / 60).toFixed(2));
        const scheduledHours = Number((e.scheduledMinutes / 60).toFixed(2));
        const payableHours = Number((workingHours + overtimeHours).toFixed(2));

        return {
          ...e,
          workingHours,
          overtimeHours,
          scheduledHours,
          payableHours,
        };
      });

      sendSuccess(res, { year, month, summaries });
    } catch (err) {
      next(err);
    }
  }
);

// GET /reports/export/payroll-excel?year=2024&month=11
router.get(
  '/export/payroll-excel',
  authenticate,
  [
    query('year').isInt({ min: 2020, max: 2100 }),
    query('month').isInt({ min: 1, max: 12 }),
  ],
  validate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const year = Number(req.query.year);
      const month = Number(req.query.month);
      const startDate = new Date(Date.UTC(year, month - 1, 1));
      const endDate = new Date(Date.UTC(year, month, 0));
      await ensureMonthlyRecords(startDate, endDate);

      const records = await prisma.attendanceRecord.findMany({
        where: { date: { gte: startDate, lte: endDate } },
        include: {
          employee: { select: { id: true, name: true, employeeCode: true, department: true } },
        },
        orderBy: [{ employee: { name: 'asc' } }, { date: 'asc' }],
      });

      const byEmployee: Record<string, any> = {};
      for (const r of records) {
        const id = r.employeeId;
        if (!byEmployee[id]) {
          byEmployee[id] = {
            code: r.employee.employeeCode,
            name: r.employee.name,
            department: r.employee.department || '—',
            presentDays: 0,
            absentDays: 0,
            leaveDays: 0,
            workingMinutes: 0,
            overtimeMinutes: 0,
            lateMinutes: 0,
            lateDays: 0,
          };
        }
        const e = byEmployee[id];
        if (r.status === 'PRESENT') e.presentDays++;
        if (r.status === 'ABSENT') e.absentDays++;
        if (r.status === 'LEAVE' || r.status === 'PERMISSION') e.leaveDays++;
        e.workingMinutes += r.workingMinutes || 0;
        e.overtimeMinutes += r.overtimeMinutes || 0;
        e.lateMinutes += r.lateMinutes || 0;
        if (r.lateMinutes > 0) e.lateDays++;
      }

      const wb = new excel4node.Workbook();
      const ws = wb.addWorksheet(`Payroll ${year}-${String(month).padStart(2, '0')}`);

      const titleStyle = wb.createStyle({
        font: { bold: true, size: 14, color: '#1E3A8A' },
      });

      const headerStyle = wb.createStyle({
        font: { bold: true, color: '#FFFFFF' },
        fill: { type: 'pattern', patternType: 'solid', fgColor: '#059669' },
        alignment: { horizontal: 'center' },
      });

      ws.cell(1, 1).string(`Monthly Payroll Summary — ${year}-${String(month).padStart(2, '0')}`).style(titleStyle);

      const headers = [
        'Employee Code',
        'Employee Name',
        'Department',
        'Present Days',
        'Absent Days',
        'Leave Days',
        'Total Work (hrs)',
        'Overtime (hrs)',
        'Late Days',
        'Late Deduct (min)',
        'Net Payable (hrs)',
      ];

      headers.forEach((h, i) => ws.cell(3, i + 1).string(h).style(headerStyle));

      const rows = Object.values(byEmployee);
      rows.forEach((r, idx) => {
        const row = idx + 4;
        const workHours = Number((r.workingMinutes / 60).toFixed(2));
        const otHours = Number((r.overtimeMinutes / 60).toFixed(2));
        const payable = Number((workHours + otHours).toFixed(2));

        ws.cell(row, 1).string(r.code);
        ws.cell(row, 2).string(r.name);
        ws.cell(row, 3).string(r.department);
        ws.cell(row, 4).number(r.presentDays);
        ws.cell(row, 5).number(r.absentDays);
        ws.cell(row, 6).number(r.leaveDays);
        ws.cell(row, 7).number(workHours);
        ws.cell(row, 8).number(otHours);
        ws.cell(row, 9).number(r.lateDays);
        ws.cell(row, 10).number(r.lateMinutes);
        ws.cell(row, 11).number(payable);
      });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename=payroll-${year}-${month}.xlsx`);

      wb.write('payroll.xlsx', res);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
