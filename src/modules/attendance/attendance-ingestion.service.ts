import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { AiParseResult } from '../ai-parser/ai-parser.service';
import { AttendanceEventType, Employee } from '../../types/prisma-shim';
import { getWeekday, parseLooseTime, timeStringToMinutes, toBusinessWallClockDate, toDateOnly, toISODateString } from '../../utils/date.utils';
import { AttendanceCalculationService } from './attendance-calculation.service';

interface IngestParams {
  employee: Employee;
  telegramMessageId: string;
  aiResult: AiParseResult;
  messageDate: Date;
}

export class AttendanceIngestionService {
  private calculator = new AttendanceCalculationService();

  async ingestFromAiResult(params: IngestParams): Promise<void> {
    const { employee, telegramMessageId, aiResult, messageDate } = params;

    // Determine event date (use message date as the reference day)
    let eventDate = toDateOnly(messageDate);

    // Parse event time
    let eventTime = toBusinessWallClockDate(messageDate);
    let offsetMinutes: number | undefined;

    if (aiResult.timeText) {
      const parsed = parseLooseTime(aiResult.timeText, eventDate);
      if (parsed) {
        eventTime = parsed.parsedDate;
        offsetMinutes = parsed.offsetMinutes !== 0 ? parsed.offsetMinutes : aiResult.offsetMinutes || undefined;
      } else {
        logger.warn(`Could not parse time text "${aiResult.timeText}", using message timestamp`);
      }
    }

    // Attribute early-morning check-outs to the prior overnight shift date.
    if (aiResult.eventType === AttendanceEventType.CHECK_OUT) {
      const previousDate = new Date(eventDate);
      previousDate.setUTCDate(previousDate.getUTCDate() - 1);
      const previousWeekday = getWeekday(previousDate);
      const previousSchedule = await prisma.workSchedule.findUnique({
        where: { employeeId_weekday: { employeeId: employee.id, weekday: previousWeekday as any } },
      });
      const checkOutMinutes = eventTime.getUTCHours() * 60 + eventTime.getUTCMinutes();
      if (
        previousSchedule?.isWorkday &&
        previousSchedule.isOvernightShift &&
        checkOutMinutes < timeStringToMinutes(previousSchedule.scheduledInTime)
      ) {
        eventDate = previousDate;
      }
    }

    // Create attendance event
    const eventData = {
        employeeId: employee.id,
        telegramMessageId,
        eventType: aiResult.eventType,
        eventTime,
        eventDate,
        rawTimeText: aiResult.timeText,
        offsetMinutes,
        aiConfidence: aiResult.confidence,
        note: aiResult.permissionNote,
        isManual: aiResult.reasoning.startsWith('Manually approved'),
      };
    const existingEvent = await prisma.attendanceEvent.findFirst({ where: { telegramMessageId } });
    if (existingEvent) {
      await prisma.attendanceEvent.update({ where: { id: existingEvent.id }, data: eventData });
    } else {
      try {
        await prisma.attendanceEvent.create({ data: eventData });
      } catch (error) {
        const isUniqueViolation = typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
        if (!isUniqueViolation) throw error;
        // Concurrent duplicate Telegram deliveries may both pass the initial lookup.
        const duplicate = await prisma.attendanceEvent.findFirst({ where: { telegramMessageId } });
        if (!duplicate) throw error;
        await prisma.attendanceEvent.update({ where: { id: duplicate.id }, data: eventData });
      }
    }

    // Handle leave/permission: create leave record
    if (
      aiResult.eventType === AttendanceEventType.LEAVE ||
      aiResult.eventType === AttendanceEventType.PERMISSION_EARLY_OUT ||
      aiResult.eventType === AttendanceEventType.PERMISSION_LATE_IN ||
      aiResult.eventType === AttendanceEventType.PERMISSION_ABSENCE
    ) {
      const leaveType = aiResult.leaveType ?? 'OTHER';
      const isFullDay = aiResult.eventType === AttendanceEventType.LEAVE;

      const existingLeave = await prisma.leavePermission.findFirst({
        where: { employeeId: employee.id, date: eventDate, type: leaveType as any },
      });
      if (!existingLeave) {
        await prisma.leavePermission.create({
          data: {
            employeeId: employee.id,
            date: eventDate,
            type: leaveType as any,
            description: aiResult.permissionNote,
            isFullDay,
            status: 'AUTO_APPROVED',
          },
        });
      }
    }

    // Recalculate daily attendance record
    await this.calculator.calculateDailyRecord(employee.id, eventDate);

    logger.info(
      `Ingested ${aiResult.eventType} event for ${employee.name} on ${toISODateString(eventDate)}`
    );
  }
}
