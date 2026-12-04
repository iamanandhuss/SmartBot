import { prisma } from '../../config/database';
import { NotFoundError, ValidationError } from '../../middleware/error.middleware';
import { AttendanceEventType, AttendanceStatus, Weekday } from '../../types/prisma-shim';
import { combineDateAndTime, getWeekday, timeStringToMinutes, toISODateString } from '../../utils/date.utils';
import { AttendanceCalculationService } from './attendance-calculation.service';
import { parseYmdToDateOnly } from './preallocated-leave.service';

const TIME_HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface UpdateAttendanceRecordInput {
  employeeId: string;
  date: Date;
  checkInTime?: string | null;
  checkOutTime?: string | null;
  status?: AttendanceStatus | 'AUTO' | null;
  note?: string | null;
  changedBy: string;
}

export interface EditEventInput {
  eventId: string;
  eventType?: AttendanceEventType;
  time?: string;
  note?: string | null;
  changedBy: string;
}

export interface CreateManualEventInput {
  employeeId: string;
  date: string;
  eventType: AttendanceEventType;
  time: string;
  note?: string | null;
  changedBy: string;
}

/** Validate optional "HH:MM" input; returns null when cleared/empty. */
export function normalizeOptionalTimeInput(value: string | null | undefined, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!TIME_HHMM_REGEX.test(trimmed)) {
    throw new ValidationError(`${label} must be in HH:MM (24-hour) format.`);
  }
  return trimmed;
}

/** Validate required "HH:MM" input. */
export function normalizeRequiredTimeInput(value: string, label: string): string {
  const trimmed = (value || '').trim();
  if (!TIME_HHMM_REGEX.test(trimmed)) {
    throw new ValidationError(`${label} must be in HH:MM (24-hour) format.`);
  }
  return trimmed;
}

/** Build UTC wall-clock Date for check-in/out on a normalized date, handling overnight shifts cleanly. */
export function buildEventTimestamp(
  normalizedDate: Date,
  timeStr: string,
  opts?: { isOvernightShift?: boolean; checkInTimeStr?: string | null }
): Date {
  const dt = combineDateAndTime(normalizedDate, timeStr);
  if (opts?.checkInTimeStr) {
    const outMins = timeStringToMinutes(timeStr);
    const inMins = timeStringToMinutes(opts.checkInTimeStr);
    if (outMins < inMins) {
      if (opts.isOvernightShift) {
        dt.setUTCDate(dt.getUTCDate() + 1);
      } else {
        throw new ValidationError(
          `Check-out time (${timeStr}) cannot be earlier than check-in time (${opts.checkInTimeStr}).`
        );
      }
    }
  }
  return dt;
}

export class AttendanceEditService {
  private calculator = new AttendanceCalculationService();

  async getRecordWithEvents(recordId: string) {
    const record = await prisma.attendanceRecord.findUnique({
      where: { id: recordId },
      include: {
        employee: {
          select: { id: true, name: true, employeeCode: true, department: true, position: true },
        },
      },
    });
    if (!record) throw new NotFoundError('AttendanceRecord', recordId);

    const events = await prisma.attendanceEvent.findMany({
      where: {
        employeeId: record.employeeId,
        eventDate: record.date,
        isDeleted: false,
      },
      orderBy: { eventTime: 'asc' },
    });

    return { ...record, events };
  }

  async updateRecordById(
    recordId: string,
    payload: Omit<UpdateAttendanceRecordInput, 'employeeId' | 'date'>
  ) {
    const existing = await prisma.attendanceRecord.findUnique({
      where: { id: recordId },
    });
    if (!existing) throw new NotFoundError('AttendanceRecord', recordId);

    return this.updateRecord({
      ...payload,
      employeeId: existing.employeeId,
      date: existing.date,
    });
  }

  async upsertRecordByEmployeeAndDate(
    payload: Omit<UpdateAttendanceRecordInput, 'date'> & { date: string }
  ) {
    const normalizedDate = parseYmdToDateOnly(payload.date);
    return this.updateRecord({
      ...payload,
      date: normalizedDate,
    });
  }

  private async reconcilePunchEvents(
    tx: any,
    opts: {
      employeeId: string;
      normalizedDate: Date;
      eventType: AttendanceEventType.CHECK_IN | AttendanceEventType.CHECK_OUT;
      existingList: any[];
      targetTimeStr: string | null | undefined;
      targetDate: Date | undefined;
      pickTargetIndex: (len: number) => number;
      cleanNote: string | null;
      auditLabel: string;
      changedBy: string;
    }
  ): Promise<void> {
    if (opts.targetTimeStr === undefined) return;
    const typeLabel = opts.eventType === AttendanceEventType.CHECK_IN ? 'check-in' : 'check-out';

    if (opts.targetTimeStr === null) {
      for (const ev of opts.existingList) {
        const updated = await tx.attendanceEvent.update({
          where: { id: ev.id },
          data: {
            isDeleted: true,
            deletedAt: new Date(),
            deletedReason: opts.auditLabel,
          },
        });
        await tx.attendanceEventAudit.create({
          data: {
            eventId: ev.id,
            changedBy: opts.changedBy,
            changeNote: `Cleared ${typeLabel}: ${opts.auditLabel}`,
            beforeJson: ev as any,
            afterJson: updated as any,
          },
        });
      }
      return;
    }

    if (!opts.targetDate) return;

    if (opts.existingList.length > 0) {
      const primary = opts.existingList[opts.pickTargetIndex(opts.existingList.length)];
      const updated = await tx.attendanceEvent.update({
        where: { id: primary.id },
        data: {
          eventTime: opts.targetDate,
          rawTimeText: opts.targetTimeStr,
          isManual: true,
          note: opts.cleanNote ?? primary.note ?? `Updated by ${opts.changedBy}`,
        },
      });
      await tx.attendanceEventAudit.create({
        data: {
          eventId: primary.id,
          changedBy: opts.changedBy,
          changeNote: `Updated ${typeLabel} to ${opts.targetTimeStr}: ${opts.auditLabel}`,
          beforeJson: primary as any,
          afterJson: updated as any,
        },
      });
      return;
    }

    const created = await tx.attendanceEvent.create({
      data: {
        employeeId: opts.employeeId,
        eventType: opts.eventType,
        eventTime: opts.targetDate,
        eventDate: opts.normalizedDate,
        rawTimeText: opts.targetTimeStr,
        isManual: true,
        note: opts.cleanNote || `Manual ${typeLabel} added by ${opts.changedBy}`,
      },
    });
    await tx.attendanceEventAudit.create({
      data: {
        eventId: created.id,
        changedBy: opts.changedBy,
        changeNote: `Added manual ${typeLabel} ${opts.targetTimeStr}: ${opts.auditLabel}`,
        beforeJson: {},
        afterJson: created as any,
      },
    });
  }

  async updateRecord(input: UpdateAttendanceRecordInput) {
    const normalizedDate = new Date(Date.UTC(
      input.date.getUTCFullYear(),
      input.date.getUTCMonth(),
      input.date.getUTCDate()
    ));

    const checkInTime = normalizeOptionalTimeInput(input.checkInTime, 'Check-in time');
    const checkOutTime = normalizeOptionalTimeInput(input.checkOutTime, 'Check-out time');

    const employee = await prisma.employee.findUnique({
      where: { id: input.employeeId },
      select: { id: true, name: true, employeeCode: true },
    });
    if (!employee) throw new NotFoundError('Employee', input.employeeId);

    const weekday = getWeekday(normalizedDate) as Weekday;
    const schedule = await prisma.workSchedule.findUnique({
      where: { employeeId_weekday: { employeeId: input.employeeId, weekday } },
    });

    const noteProvided = input.note !== undefined;
    const cleanNote = input.note ? input.note.trim() : null;
    const auditLabel = cleanNote || `Edited by ${input.changedBy}`;

    await prisma.$transaction(async (tx) => {
      const existingEvents = await tx.attendanceEvent.findMany({
        where: {
          employeeId: input.employeeId,
          eventDate: normalizedDate,
          isDeleted: false,
        },
        orderBy: { eventTime: 'asc' },
      });

      const checkIns = existingEvents.filter((e) => e.eventType === AttendanceEventType.CHECK_IN);
      const checkOuts = existingEvents.filter((e) => e.eventType === AttendanceEventType.CHECK_OUT);

      let effectiveInStr: string | null = null;
      if (checkInTime !== undefined) {
        effectiveInStr = checkInTime;
      } else if (checkIns.length > 0) {
        const d = checkIns[0].eventTime;
        effectiveInStr = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
      }

      const newCheckInDate =
        checkInTime !== undefined && checkInTime !== null
          ? buildEventTimestamp(normalizedDate, checkInTime)
          : undefined;
      const newCheckOutDate =
        checkOutTime !== undefined && checkOutTime !== null
          ? buildEventTimestamp(normalizedDate, checkOutTime, {
              isOvernightShift: Boolean(schedule?.isOvernightShift),
              checkInTimeStr: effectiveInStr,
            })
          : undefined;

      if (newCheckInDate && checkOutTime === undefined && checkOuts.length > 0) {
        const latestOut = checkOuts[checkOuts.length - 1].eventTime;
        if (!schedule?.isOvernightShift && newCheckInDate > latestOut) {
          const outLabel = `${String(latestOut.getUTCHours()).padStart(2, '0')}:${String(latestOut.getUTCMinutes()).padStart(2, '0')}`;
          throw new ValidationError(
            `Check-in time (${checkInTime}) cannot be later than check-out time (${outLabel}).`
          );
        }
      }

      await this.reconcilePunchEvents(tx, {
        employeeId: input.employeeId,
        normalizedDate,
        eventType: AttendanceEventType.CHECK_IN,
        existingList: checkIns,
        targetTimeStr: checkInTime,
        targetDate: newCheckInDate,
        pickTargetIndex: () => 0,
        cleanNote,
        auditLabel,
        changedBy: input.changedBy,
      });

      await this.reconcilePunchEvents(tx, {
        employeeId: input.employeeId,
        normalizedDate,
        eventType: AttendanceEventType.CHECK_OUT,
        existingList: checkOuts,
        targetTimeStr: checkOutTime,
        targetDate: newCheckOutDate,
        pickTargetIndex: (len) => len - 1,
        cleanNote,
        auditLabel,
        changedBy: input.changedBy,
      });
    });

    await this.calculator.calculateDailyRecord(input.employeeId, normalizedDate);

    // Apply optional status override and/or note on AttendanceRecord
    const explicitStatus =
      input.status && input.status !== 'AUTO' ? (input.status as AttendanceStatus) : undefined;

    if (explicitStatus || noteProvided) {
      await prisma.attendanceRecord.update({
        where: { employeeId_date: { employeeId: input.employeeId, date: normalizedDate } },
        data: {
          ...(explicitStatus ? { status: explicitStatus } : {}),
          ...(noteProvided ? { note: cleanNote } : {}),
          calculatedAt: new Date(),
        },
      });
    }

    return prisma.attendanceRecord.findUnique({
      where: { employeeId_date: { employeeId: input.employeeId, date: normalizedDate } },
      include: {
        employee: { select: { id: true, name: true, employeeCode: true, department: true } },
      },
    });
  }

  async createManualEvent(input: CreateManualEventInput) {
    const normalizedDate = parseYmdToDateOnly(input.date);
    const cleanTime = normalizeRequiredTimeInput(input.time, 'Event time');
    const employee = await prisma.employee.findUnique({
      where: { id: input.employeeId },
      select: { id: true },
    });
    if (!employee) throw new NotFoundError('Employee', input.employeeId);

    const eventTime = buildEventTimestamp(normalizedDate, cleanTime);
    const cleanNote = input.note?.trim() || `Added manually by ${input.changedBy}`;

    const created = await prisma.$transaction(async (tx) => {
      const ev = await tx.attendanceEvent.create({
        data: {
          employeeId: input.employeeId,
          eventType: input.eventType,
          eventTime,
          eventDate: normalizedDate,
          rawTimeText: cleanTime,
          isManual: true,
          note: cleanNote,
        },
        include: {
          employee: { select: { id: true, name: true, employeeCode: true, department: true } },
        },
      });
      await tx.attendanceEventAudit.create({
        data: {
          eventId: ev.id,
          changedBy: input.changedBy,
          changeNote: `Manual event created (${input.eventType} @ ${cleanTime})`,
          beforeJson: {},
          afterJson: ev as any,
        },
      });
      return ev;
    });

    await this.calculator.calculateDailyRecord(input.employeeId, normalizedDate);
    return created;
  }

  async updateEvent(input: EditEventInput) {
    const existing = await prisma.attendanceEvent.findUnique({
      where: { id: input.eventId },
    });
    if (!existing || existing.isDeleted) {
      throw new NotFoundError('AttendanceEvent', input.eventId);
    }

    const cleanTime = input.time !== undefined
      ? normalizeRequiredTimeInput(input.time, 'Event time')
      : undefined;

    const newEventTime = cleanTime
      ? combineDateAndTime(existing.eventDate, cleanTime)
      : existing.eventTime;

    const nextType = input.eventType ?? existing.eventType;
    const cleanNote = input.note !== undefined ? (input.note ? input.note.trim() : null) : existing.note;

    const updated = await prisma.$transaction(async (tx) => {
      const ev = await tx.attendanceEvent.update({
        where: { id: input.eventId },
        data: {
          eventType: nextType,
          eventTime: newEventTime,
          ...(cleanTime ? { rawTimeText: cleanTime } : {}),
          isManual: true,
          note: cleanNote,
        },
        include: {
          employee: { select: { id: true, name: true, employeeCode: true, department: true } },
        },
      });
      await tx.attendanceEventAudit.create({
        data: {
          eventId: ev.id,
          changedBy: input.changedBy,
          changeNote: `Edited event (${existing.eventType} -> ${nextType}${cleanTime ? ` @ ${cleanTime}` : ''}) on ${toISODateString(existing.eventDate)}`,
          beforeJson: existing as any,
          afterJson: ev as any,
        },
      });
      return ev;
    });

    await this.calculator.calculateDailyRecord(existing.employeeId, existing.eventDate);
    return updated;
  }

  async deleteEvent(opts: { eventId: string; reason?: string; changedBy: string }) {
    const existing = await prisma.attendanceEvent.findUnique({
      where: { id: opts.eventId },
    });
    if (!existing || existing.isDeleted) {
      throw new NotFoundError('AttendanceEvent', opts.eventId);
    }

    const cleanReason = opts.reason?.trim() || `Deleted by ${opts.changedBy}`;
    const updated = await prisma.$transaction(async (tx) => {
      const ev = await tx.attendanceEvent.update({
        where: { id: opts.eventId },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
          deletedReason: cleanReason,
        },
      });
      await tx.attendanceEventAudit.create({
        data: {
          eventId: ev.id,
          changedBy: opts.changedBy,
          changeNote: cleanReason,
          beforeJson: existing as any,
          afterJson: ev as any,
        },
      });
      return ev;
    });

    await this.calculator.calculateDailyRecord(existing.employeeId, existing.eventDate);
    return updated;
  }
}
