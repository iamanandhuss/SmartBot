/**
 * Reprocess all stored Telegram messages.
 * Re-parses them with the updated AI parser, links them to employees,
 * and creates attendance events + records.
 */

const { PrismaClient } = require('@prisma/client');
const path = require('path');

// Load env
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const prisma = new PrismaClient();

// ── Inline rule-based parser (mirrors ai-parser.service.ts) ──────────────────

function ruleBasedParse(text) {
  const lower = text.toLowerCase().trim();

  // CHECK_IN patterns
  const checkInPatterns = [
    /^(?:time\s+)?in\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^login\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^start\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^(?:good\s+)?morning\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
  ];

  for (const pattern of checkInPatterns) {
    const match = lower.match(pattern);
    if (match) {
      const h = match[1].padStart(2, '0');
      const m = match[2];
      const offset = match[3] ? parseInt(match[3], 10) : 0;
      return {
        isAttendanceMessage: true,
        eventType: 'CHECK_IN',
        timeText: `${h}:${m}`,
        offsetMinutes: offset || undefined,
        confidence: 0.95,
        reasoning: `Rule-based: check-in pattern`,
      };
    }
  }

  // CHECK_OUT patterns
  const checkOutPatterns = [
    /^(?:time\s+)?out\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^logout\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^done\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
  ];

  for (const pattern of checkOutPatterns) {
    const match = lower.match(pattern);
    if (match) {
      const h = match[1].padStart(2, '0');
      const m = match[2];
      const offset = match[3] ? parseInt(match[3], 10) : 0;
      return {
        isAttendanceMessage: true,
        eventType: 'CHECK_OUT',
        timeText: `${h}:${m}`,
        offsetMinutes: offset || undefined,
        confidence: 0.95,
        reasoning: `Rule-based: check-out pattern`,
      };
    }
  }

  // Bare "in" / "out"
  if (/^(time\s+)?in$/i.test(lower)) {
    return { isAttendanceMessage: true, eventType: 'CHECK_IN', confidence: 0.85, reasoning: 'Bare in' };
  }
  if (/^(time\s+)?out$/i.test(lower)) {
    return { isAttendanceMessage: true, eventType: 'CHECK_OUT', confidence: 0.85, reasoning: 'Bare out' };
  }

  // LEAVE patterns
  if (/(?:today\s+(?:off|leave|absent|holiday))|(?:(?:off|leave|absent)\s+today)/i.test(lower)) {
    return { isAttendanceMessage: true, eventType: 'LEAVE', leaveType: 'OTHER', confidence: 0.90, reasoning: 'Leave/off pattern' };
  }
  if (/(?:on\s+leave|taking\s+leave|sick\s+leave|emergency\s+leave|not\s+coming)/i.test(lower)) {
    let leaveType = 'OTHER';
    if (/sick/i.test(lower)) leaveType = 'SICK_LEAVE';
    if (/emergency/i.test(lower)) leaveType = 'EMERGENCY_LEAVE';
    return { isAttendanceMessage: true, eventType: 'LEAVE', leaveType, confidence: 0.90, reasoning: 'Leave keyword' };
  }

  // PERMISSION patterns
  if (/(?:permission|early\s+out|early\s+leave|need\s+(?:to\s+)?leave\s+early|leaving\s+early)/i.test(lower)) {
    return { isAttendanceMessage: true, eventType: 'PERMISSION_EARLY_OUT', permissionNote: text, confidence: 0.85, reasoning: 'Permission pattern' };
  }
  if (/(?:coming\s+late|will\s+be\s+late|running\s+late)/i.test(lower)) {
    return { isAttendanceMessage: true, eventType: 'PERMISSION_LATE_IN', permissionNote: text, confidence: 0.85, reasoning: 'Late-in pattern' };
  }

  return null; // Not attendance
}

function parseTimeText(timeText, baseDate) {
  const match = timeText.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const h = parseInt(match[1], 10);
  const m = parseInt(match[2], 10);
  if (h > 23 || m > 59) return null;
  const d = new Date(baseDate);
  d.setUTCHours(h, m, 0, 0);
  return d;
}

function toDateOnly(date) {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

async function main() {
  console.log('🔄 Reprocessing all stored Telegram messages...\n');

  // Load all messages
  const messages = await prisma.telegramMessage.findMany({
    orderBy: { messageDate: 'asc' },
  });

  console.log(`Found ${messages.length} stored messages.\n`);

  // Load employees by telegram ID
  const employees = await prisma.employee.findMany();
  const empByTelegramId = {};
  for (const emp of employees) {
    if (emp.telegramId) empByTelegramId[emp.telegramId] = emp;
  }
  console.log(`Found ${employees.length} employees: ${employees.map(e => `${e.name} (TG:${e.telegramId})`).join(', ')}\n`);

  // Clear existing events and records to avoid duplicates
  await prisma.attendanceEvent.deleteMany({});
  await prisma.attendanceRecord.deleteMany({});
  await prisma.leavePermission.deleteMany({});
  await prisma.aiReviewQueue.deleteMany({});
  console.log('Cleared existing events/records.\n');

  let processed = 0;
  let attendance = 0;
  let ignored = 0;
  let noEmployee = 0;

  for (const msg of messages) {
    const employee = empByTelegramId[msg.telegramUserId];
    const parseResult = ruleBasedParse(msg.text);

    if (!parseResult || !parseResult.isAttendanceMessage) {
      // Not attendance
      await prisma.telegramMessage.update({
        where: { id: msg.id },
        data: { parseStatus: 'IGNORED', employeeId: employee?.id || null },
      });
      ignored++;
      console.log(`  ❌ IGNORED: "${msg.text}" (not attendance)`);
      continue;
    }

    if (!employee) {
      await prisma.telegramMessage.update({
        where: { id: msg.id },
        data: { parseStatus: 'IGNORED', employeeId: null },
      });
      noEmployee++;
      console.log(`  ⚠️  NO EMPLOYEE: "${msg.text}" from TG user ${msg.telegramUserId}`);
      continue;
    }

    // Parse time
    const eventDate = toDateOnly(msg.messageDate);
    let eventTime = msg.messageDate; // default to message time

    if (parseResult.timeText) {
      const parsed = parseTimeText(parseResult.timeText, msg.messageDate);
      if (parsed) eventTime = parsed;
    }

    // Create attendance event
    await prisma.attendanceEvent.create({
      data: {
        employeeId: employee.id,
        telegramMessageId: msg.id,
        eventType: parseResult.eventType,
        eventTime,
        eventDate,
        rawTimeText: parseResult.timeText || null,
        offsetMinutes: parseResult.offsetMinutes || null,
        aiConfidence: parseResult.confidence,
        note: parseResult.permissionNote || null,
        isManual: false,
      },
    });

    // If LEAVE, create leave record
    if (parseResult.eventType === 'LEAVE') {
      await prisma.leavePermission.create({
        data: {
          employeeId: employee.id,
          date: eventDate,
          type: parseResult.leaveType || 'OTHER',
          description: msg.text,
          isFullDay: true,
          status: 'AUTO_APPROVED',
        },
      }).catch(() => {}); // ignore if exists
    }

    // Update telegram message
    await prisma.telegramMessage.update({
      where: { id: msg.id },
      data: { parseStatus: 'PARSED', employeeId: employee.id },
    });

    attendance++;
    console.log(`  ✅ ${parseResult.eventType}: "${msg.text}" → time: ${parseResult.timeText || '(none)'} for ${employee.name}`);
  }

  // ── Now calculate daily attendance records ───────────────────────────────
  console.log('\n📊 Calculating attendance records...\n');

  // Get all unique employee+date combos from events
  const events = await prisma.attendanceEvent.findMany({
    select: { employeeId: true, eventDate: true },
    distinct: ['employeeId', 'eventDate'],
  });

  for (const { employeeId, eventDate } of events) {
    const normalizedDate = toDateOnly(eventDate);
    const days = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
    const weekday = days[normalizedDate.getUTCDay()];

    const schedule = await prisma.workSchedule.findUnique({
      where: { employeeId_weekday: { employeeId, weekday } },
    });

    const dayEvents = await prisma.attendanceEvent.findMany({
      where: { employeeId, eventDate: normalizedDate, isDeleted: false },
      orderBy: { eventTime: 'asc' },
    });

    const leave = await prisma.leavePermission.findFirst({
      where: { employeeId, date: normalizedDate, status: { in: ['APPROVED', 'AUTO_APPROVED'] } },
    });

    let status = 'PENDING';
    let firstCheckIn = null;
    let lastCheckOut = null;
    let workingMinutes = null;
    let scheduledMinutes = null;
    let lateMinutes = 0;
    let earlyDepartureMinutes = 0;
    let overtimeMinutes = 0;
    let hasMissingIn = false;
    let hasMissingOut = false;

    const checkIns = dayEvents.filter(e => e.eventType === 'CHECK_IN');
    const checkOuts = dayEvents.filter(e => e.eventType === 'CHECK_OUT');
    const hasLeave = dayEvents.some(e => e.eventType === 'LEAVE');

    if (!schedule || !schedule.isWorkday) {
      status = 'WEEKEND';
    } else if (hasLeave || (leave && leave.isFullDay)) {
      status = 'LEAVE';
    } else {
      firstCheckIn = checkIns.length > 0 ? checkIns[0].eventTime : null;
      lastCheckOut = checkOuts.length > 0 ? checkOuts[checkOuts.length - 1].eventTime : null;

      // Calculate scheduled times
      const [inH, inM] = schedule.scheduledInTime.split(':').map(Number);
      const [outH, outM] = schedule.scheduledOutTime.split(':').map(Number);
      const scheduledIn = new Date(normalizedDate);
      scheduledIn.setUTCHours(inH, inM, 0, 0);
      const scheduledOut = new Date(normalizedDate);
      scheduledOut.setUTCHours(outH, outM, 0, 0);
      scheduledMinutes = Math.round((scheduledOut - scheduledIn) / 60000);

      const grace = schedule.graceMinutes || 5;

      if (firstCheckIn) {
        const rawLate = Math.round((firstCheckIn - scheduledIn) / 60000);
        lateMinutes = Math.max(0, rawLate - grace);
      } else {
        hasMissingIn = true;
      }

      if (lastCheckOut) {
        const rawEarly = Math.round((scheduledOut - lastCheckOut) / 60000);
        earlyDepartureMinutes = Math.max(0, rawEarly - grace);
      } else {
        hasMissingOut = true;
      }

      if (firstCheckIn && lastCheckOut) {
        workingMinutes = Math.round((lastCheckOut - firstCheckIn) / 60000);
        if (workingMinutes < 0) workingMinutes = 0;
        const rawOT = workingMinutes - scheduledMinutes;
        overtimeMinutes = Math.max(0, rawOT - 30);
      }

      if (firstCheckIn) {
        status = 'PRESENT';
      } else {
        status = 'PENDING';
      }
    }

    await prisma.attendanceRecord.upsert({
      where: { employeeId_date: { employeeId, date: normalizedDate } },
      create: {
        employeeId,
        date: normalizedDate,
        status,
        firstCheckIn,
        lastCheckOut,
        workingMinutes,
        scheduledMinutes,
        lateMinutes,
        earlyDepartureMinutes,
        overtimeMinutes,
        hasMissingIn,
        hasMissingOut,
        calculatedAt: new Date(),
      },
      update: {
        status,
        firstCheckIn,
        lastCheckOut,
        workingMinutes,
        scheduledMinutes,
        lateMinutes,
        earlyDepartureMinutes,
        overtimeMinutes,
        hasMissingIn,
        hasMissingOut,
        calculatedAt: new Date(),
      },
    });

    const emp = employees.find(e => e.id === employeeId);
    console.log(`  📅 ${emp?.name} on ${normalizedDate.toISOString().split('T')[0]}: ${status} | In: ${firstCheckIn?.toISOString()?.slice(11,16) || '-'} Out: ${lastCheckOut?.toISOString()?.slice(11,16) || '-'} | Late: ${lateMinutes}m | Working: ${workingMinutes || '-'}m`);
  }

  console.log(`\n✅ Done! Processed: ${messages.length} messages → ${attendance} attendance, ${ignored} ignored, ${noEmployee} no-employee`);

  // Final check
  const recordCount = await prisma.attendanceRecord.count();
  const eventCount = await prisma.attendanceEvent.count();
  console.log(`\n📊 Database now has: ${eventCount} events, ${recordCount} daily records\n`);

  await prisma.$disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
