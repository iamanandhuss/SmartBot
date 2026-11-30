import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { Telegraf } from 'telegraf';
import { toDateOnly, toISODateString, getWeekday, timeStringToMinutes } from '../../utils/date.utils';
import { Weekday } from '../../types/prisma-shim';

export class ScheduledAlertsService {
  private sentLateAlerts = new Set<string>(); // key: `YYYY-MM-DD:employeeId`
  private sentOutAlerts = new Set<string>();  // key: `YYYY-MM-DD:employeeId`

  constructor(private bot: Telegraf) {}

  /**
   * Run all periodic alert checks. Called by maintenance timer.
   */
  async runAlertChecks(): Promise<void> {
    const now = new Date();
    await this.checkLateReminders(now);
    await this.checkMissingCheckOutReminders(now);
  }

  /**
   * Send reminder to employees who have not clocked in by usualTimeIn + graceMinutes.
   */
  async checkLateReminders(now: Date = new Date()): Promise<void> {
    const today = toDateOnly(now);
    const dateKey = toISODateString(today);
    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    const weekday = getWeekday(today) as Weekday;

    try {
      // Find all active employees with a telegramId
      const employees = await prisma.employee.findMany({
        where: { isActive: true, telegramId: { not: null } },
        include: {
          workSchedules: { where: { weekday } },
          users: { select: { usualTimeIn: true, graceMinutes: true } },
          attendanceRecords: { where: { date: today } },
        },
      });

      for (const emp of employees) {
        if (!emp.telegramId) continue;
        const alertKey = `${dateKey}:${emp.id}`;
        if (this.sentLateAlerts.has(alertKey)) continue;

        const schedule = emp.workSchedules[0];
        if (schedule && !schedule.isWorkday) continue; // Weekend or off-day

        // Determine target in-time
        const userUsualIn = emp.users[0]?.usualTimeIn;
        const targetInStr = userUsualIn || schedule?.scheduledInTime || '09:00';
        const grace = emp.users[0]?.graceMinutes ?? schedule?.graceMinutes ?? 5;
        const targetMinutes = timeStringToMinutes(targetInStr) + grace;

        // If current time is past scheduled time + grace, and employee has no firstCheckIn
        if (currentMinutes >= targetMinutes) {
          const record = emp.attendanceRecords[0];
          const hasCheckIn = !!record?.firstCheckIn;
          const isOnLeave = record?.status === 'LEAVE' || record?.status === 'HOLIDAY';

          if (!hasCheckIn && !isOnLeave) {
            this.sentLateAlerts.add(alertKey);
            await this.bot.telegram.sendMessage(
              emp.telegramId,
              `⚠️ *Attendance Reminder*\n\n` +
              `Good day, *${emp.name}*!\n` +
              `You have not clocked in yet for today (*${dateKey}*).\n` +
              `Your regular check-in time is *${targetInStr}*.\n\n` +
              `👉 Use the buttons below or send /punch to check in now.`,
              { parse_mode: 'Markdown' }
            ).catch((err) => {
              logger.warn(`Could not send late alert to ${emp.name} (${emp.telegramId}): ${err.message}`);
            });
            logger.info(`Sent late check-in reminder to ${emp.name} (${emp.telegramId})`);
          }
        }
      }
    } catch (error) {
      logger.error('Error in checkLateReminders:', error);
    }
  }

  /**
   * Send reminder to employees who clocked in today but have not punched out by evening.
   */
  async checkMissingCheckOutReminders(now: Date = new Date()): Promise<void> {
    const today = toDateOnly(now);
    const dateKey = toISODateString(today);
    const currentMinutes = now.getHours() * 60 + now.getMinutes();

    // Only alert after 18:30 (6:30 PM)
    if (currentMinutes < 18 * 60 + 30) return;

    try {
      const records = await prisma.attendanceRecord.findMany({
        where: {
          date: today,
          firstCheckIn: { not: null },
          lastCheckOut: null,
          employee: { isActive: true, telegramId: { not: null } },
        },
        include: {
          employee: { select: { id: true, name: true, telegramId: true } },
        },
      });

      for (const rec of records) {
        if (!rec.employee.telegramId) continue;
        const alertKey = `${dateKey}:${rec.employee.id}`;
        if (this.sentOutAlerts.has(alertKey)) continue;

        this.sentOutAlerts.add(alertKey);
        await this.bot.telegram.sendMessage(
          rec.employee.telegramId,
          `🔔 *Punch Out Reminder*\n\n` +
          `Hi *${rec.employee.name}*,\n` +
          `You checked in today, but no check-out has been recorded yet.\n\n` +
          `👉 Please send /punch or click *🔴 Punch Out* if you have finished work for the day!`,
          { parse_mode: 'Markdown' }
        ).catch((err) => {
          logger.warn(`Could not send punch-out reminder to ${rec.employee.name}: ${err.message}`);
        });
        logger.info(`Sent punch-out reminder to ${rec.employee.name}`);
      }
    } catch (error) {
      logger.error('Error in checkMissingCheckOutReminders:', error);
    }
  }

  /**
   * Generate formatted daily digest text for admins.
   */
  async getDailyDigest(date: Date = new Date()): Promise<string> {
    const targetDate = toDateOnly(date);
    const dateStr = toISODateString(targetDate);

    const [totalActive, records] = await Promise.all([
      prisma.employee.count({ where: { isActive: true } }),
      prisma.attendanceRecord.findMany({
        where: { date: targetDate, employee: { isActive: true } },
        include: { employee: { select: { name: true } } },
      }),
    ]);

    const present = records.filter((r) => r.status === 'PRESENT').length;
    const absent = records.filter((r) => r.status === 'ABSENT').length;
    const onLeave = records.filter((r) => r.status === 'LEAVE' || r.status === 'PERMISSION').length;
    const late = records.filter((r) => r.lateMinutes > 0).length;
    const pendingOut = records.filter((r) => r.firstCheckIn && !r.lastCheckOut).length;

    return (
      `📊 *Daily Attendance Digest — ${dateStr}*\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `👥 *Total Active Employees:* ${totalActive}\n` +
      `🟢 *Present:* ${present}\n` +
      `⏰ *Late Arrivals:* ${late}\n` +
      `⏳ *Working Now (No Out Yet):* ${pendingOut}\n` +
      `🏖 *On Leave / Permission:* ${onLeave}\n` +
      `🔴 *Absent:* ${absent}\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
      `_Automated report generated at ${new Date().toLocaleTimeString()}._`
    );
  }

  /**
   * Send daily digest to all registered Admins with Telegram IDs.
   */
  async broadcastDailyDigest(date: Date = new Date()): Promise<number> {
    const text = await this.getDailyDigest(date);
    const admins = await prisma.user.findMany({
      where: { role: 'ADMIN', telegramId: { not: null }, isActive: true },
      select: { telegramId: true, name: true },
    });

    let sent = 0;
    for (const admin of admins) {
      if (!admin.telegramId) continue;
      try {
        await this.bot.telegram.sendMessage(admin.telegramId, text, { parse_mode: 'Markdown' });
        sent++;
      } catch (err: any) {
        logger.warn(`Could not send digest to admin ${admin.name}: ${err.message}`);
      }
    }
    return sent;
  }
}
