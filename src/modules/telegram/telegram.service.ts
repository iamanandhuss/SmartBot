import { Telegraf, Context, Markup } from 'telegraf';
import { Message } from 'telegraf/types';
import { prisma } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { AiParserService, AiParseResult } from '../ai-parser/ai-parser.service';
import { AttendanceIngestionService } from '../attendance/attendance-ingestion.service';
import { AttendanceCalculationService } from '../attendance/attendance-calculation.service';
import { buildAttendanceParseContext } from '../attendance/attendance-parse-context';
import { AnalystActor } from '../ai-analyst/analyst-schema';
import { TelegramAnalystHandler } from '../ai-analyst/analyst-telegram.handler';
import { checkReadOnlyHealth } from '../../config/readonly-database';
import { ScheduledAlertsService } from './scheduled-alerts.service';
import { AttendanceEventType, ParseStatus, RegularizationStatus, ReviewStatus, UserRole } from '../../types/prisma-shim';
import { toBusinessWallClockDate, toDateOnly, toISODateString } from '../../utils/date.utils';

export class TelegramBotService {
  private bot: Telegraf;
  private aiParser: AiParserService;
  private ingestion: AttendanceIngestionService;
  private calculator: AttendanceCalculationService;
  private alertsService: ScheduledAlertsService;
  private analystHandler: TelegramAnalystHandler;
  private isRunning = false;

  constructor() {
    this.bot = new Telegraf(config.telegram.botToken);
    this.aiParser = new AiParserService();
    this.ingestion = new AttendanceIngestionService();
    this.calculator = new AttendanceCalculationService();
    this.alertsService = new ScheduledAlertsService(this.bot);
    this.analystHandler = new TelegramAnalystHandler({
      bot: this.bot,
      resolveActor: (ctx) => this.resolveAnalystActor(ctx),
      replyUnlinked: (ctx, tgId) => this.replyUnlinkedTelegram(ctx, tgId),
      replyPrivately: (ctx, text, extra) => this.replyPrivately(ctx, text, extra),
    });
    this.setupHandlers();
  }

  private isAllowedGroup(chatId: number | string): boolean {
    if (config.telegram.allowedGroupIds.length === 0) return true;
    return config.telegram.allowedGroupIds.includes(String(chatId));
  }

  public getAlertsService(): ScheduledAlertsService {
    return this.alertsService;
  }

  /**
   * Main persistent custom keyboard for quick 1-tap actions.
   */
  private getMainKeyboard() {
    return Markup.keyboard([
      ['☕ Start Break', '🔙 End Break'],
      ['📊 My Status', '📝 Regularize'],
      ['🌐 Open Dashboard'],
    ]).resize();
  }

  private async bindTelegramToEmployee(employeeId: string, cleanId: string, cleanUsername?: string) {
    if (!cleanId || cleanId === 'unknown') return;
    await prisma.$transaction(async (tx) => {
      await tx.employee.update({
        where: { id: employeeId },
        data: {
          telegramId: cleanId,
          ...(cleanUsername ? { telegramUsername: cleanUsername } : {}),
        },
      });
      await tx.user.updateMany({
        where: { employeeId },
        data: { telegramId: cleanId },
      });
    }).catch(() => {});
  }

  /**
   * Look up an active admin-created employee linked by Telegram ID, @username,
   * optional leading Employee Code, or unique exact full name (never creates accounts).
   */
  private async resolveLinkedEmployee(
    tgId?: string | number,
    username?: string,
    fullName?: string,
    codeHint?: string
  ) {
    const cleanId = tgId ? String(tgId).trim() : '';
    const cleanUsername = username?.trim().replace(/^@/, '') || '';
    const employeeInclude = {
      workSchedules: true,
      users: {
        select: { role: true, usualTimeIn: true, usualTimeOut: true },
        orderBy: { createdAt: 'asc' as const },
        take: 1,
      },
    };

    if (cleanId && cleanId !== 'unknown') {
      const byId = await prisma.employee.findUnique({
        where: { telegramId: cleanId },
        include: employeeInclude,
      });
      if (byId && byId.isActive) {
        if (cleanUsername && byId.telegramUsername !== cleanUsername) {
          await prisma.employee
            .update({ where: { id: byId.id }, data: { telegramUsername: cleanUsername } })
            .catch(() => {});
        }
        return byId;
      }
      if (byId && !byId.isActive) return null;
    }

    if (cleanUsername) {
      const byUsername = await prisma.employee.findFirst({
        where: {
          telegramUsername: { equals: cleanUsername, mode: 'insensitive' },
          isActive: true,
        },
        include: employeeInclude,
      });

      if (byUsername && (!byUsername.telegramId || byUsername.telegramId === cleanId)) {
        if (!byUsername.telegramId && cleanId && cleanId !== 'unknown') {
          await this.bindTelegramToEmployee(byUsername.id, cleanId, cleanUsername);
        }
        return byUsername;
      }
    }

    if (codeHint) {
      const byCode = await prisma.employee.findFirst({
        where: {
          employeeCode: { equals: codeHint, mode: 'insensitive' },
          isActive: true,
        },
        include: employeeInclude,
      });

      if (byCode && (!byCode.telegramId || byCode.telegramId === cleanId)) {
        if (!byCode.telegramId && cleanId && cleanId !== 'unknown') {
          await this.bindTelegramToEmployee(byCode.id, cleanId, cleanUsername);
        }
        return byCode;
      }
    }

    if (fullName && fullName.trim()) {
      const unlinkedByName = await prisma.employee.findMany({
        where: {
          isActive: true,
          telegramId: null,
          name: { equals: fullName.trim(), mode: 'insensitive' },
        },
        include: employeeInclude,
        take: 2,
      });

      if (unlinkedByName.length === 1) {
        const matched = unlinkedByName[0];
        if (cleanId && cleanId !== 'unknown') {
          await this.bindTelegramToEmployee(matched.id, cleanId, cleanUsername);
        }
        return matched;
      }
    }

    return null;
  }

  private async resolveAnalystActor(ctx: Context): Promise<AnalystActor | null> {
    const tgId = ctx.from?.id ? String(ctx.from.id).trim() : '';
    if (!tgId || tgId === 'unknown') return null;

    const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);
    if (emp) {
      let role = (emp.users?.[0]?.role as UserRole | undefined) ?? undefined;
      if (!role) {
        const directUser = await prisma.user.findFirst({
          where: {
            OR: [{ employeeId: emp.id }, { telegramId: tgId }],
            isActive: true,
          },
          select: { role: true },
          orderBy: { role: 'asc' },
        });
        role = (directUser?.role as UserRole | undefined) ?? UserRole.VIEWER;
      }

      return {
        telegramId: tgId,
        employeeId: emp.id,
        employeeName: emp.name,
        employeeCode: emp.employeeCode,
        role,
      };
    }

    const portalUser = await prisma.user.findUnique({
      where: { telegramId: tgId },
      select: { id: true, name: true, role: true, isActive: true, employeeId: true },
    });
    if (portalUser && portalUser.isActive) {
      return {
        telegramId: tgId,
        employeeId: portalUser.employeeId || `portal_${portalUser.id}`,
        employeeName: portalUser.name,
        employeeCode: portalUser.role === 'ADMIN' ? 'ADMIN' : 'PORTAL',
        role: portalUser.role as UserRole,
      };
    }

    return null;
  }

  private async sendDirectMessage(
    telegramUserId: string | number | undefined,
    text: string,
    extra?: Parameters<Telegraf['telegram']['sendMessage']>[2]
  ): Promise<void> {
    if (!telegramUserId || telegramUserId === 'unknown') return;
    await this.bot.telegram.sendMessage(String(telegramUserId), text, extra).catch((err) => {
      logger.debug(`Could not send private DM to user ${telegramUserId}: ${err?.message || err}`);
    });
  }

  /**
   * Bot is strictly forbidden from sending messages inside groups.
   * Replies in-place only for private chats; otherwise DMs the triggering user directly.
   */
  private async replyPrivately(
    ctx: Context,
    text: string,
    extra?: Parameters<Telegraf['telegram']['sendMessage']>[2]
  ): Promise<void> {
    if (ctx.chat?.type === 'private') {
      await ctx.reply(text, extra).catch((err) => {
        logger.debug(`Could not reply in private chat: ${err?.message || err}`);
      });
      return;
    }

    await this.sendDirectMessage(ctx.from?.id, text, extra);
  }

  private async replyUnlinkedTelegram(ctx: Context, tgId: string): Promise<void> {
    await this.replyPrivately(
      ctx,
      `ℹ️ *Telegram Account Not Linked*\n\n` +
      `🆔 *Your Telegram ID:* \`${tgId}\`\n` +
      `Web portal sign-in uses your *Employee Code & Passkey* created by your Administrator.\n\n` +
      `If you need Telegram punch alerts, share your Telegram ID or \`@username\` with your Admin so they can link it to your profile.`,
      { parse_mode: 'Markdown' }
    );
  }

  private getFrontendUrl(): string {
    return config.frontendUrl.replace(/\/$/, '');
  }

  /**
   * Telegram rejects localhost, loopback, and private IPs inside inline URL buttons
   * with `400: Bad Request: inline keyboard button URL ... is invalid`.
   */
  private isPublicButtonUrl(urlStr: string): boolean {
    try {
      const parsed = new URL(urlStr);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      if (
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host === '0.0.0.0' ||
        host.endsWith('.local') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      ) {
        return false;
      }
      return host.includes('.');
    } catch {
      return false;
    }
  }

  private async replyDashboardLink(ctx: Context): Promise<void> {
    const url = this.getFrontendUrl();
    if (this.isPublicButtonUrl(url)) {
      await this.replyPrivately(
        ctx,
        `🌐 *Attendance Web Dashboard*\n\n` +
        `Click below to open your attendance history, schedules, and analytics:`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [Markup.button.url('🚀 Open Web Dashboard', url)],
          ]),
        }
      );
      return;
    }

    await this.replyPrivately(
      ctx,
      `🌐 *Attendance Web Dashboard (Local Mode)*\n\n` +
      `Open this link in your browser on this computer:\n` +
      `👉 ${url}\n\n` +
      `ℹ️ Telegram blocks \`localhost\` URLs inside clickable inline buttons. ` +
      `Once you deploy to a public HTTPS domain (or expose Vite with \`ngrok\`) and set \`FRONTEND_URL\` in \`backend/.env\`, clicking *Open Dashboard* will launch it directly as a button.`,
      { parse_mode: 'Markdown' }
    );
  }

  /**
   * Main inline keyboard with interactive buttons.
   */
  private getPunchInlineKeyboard() {
    const url = this.getFrontendUrl();
    const dashboardButton = this.isPublicButtonUrl(url)
      ? Markup.button.url('🌐 Open Web Dashboard', url)
      : Markup.button.callback('🌐 Open Web Dashboard', 'action_open_dashboard');

    return Markup.inlineKeyboard([
      [
        Markup.button.callback('☕ Start Break', 'action_break_start'),
        Markup.button.callback('🔙 End Break', 'action_break_end'),
      ],
      [
        Markup.button.callback('📊 Today Status', 'action_status'),
        Markup.button.callback('📝 Regularize', 'action_prompt_regularize'),
      ],
      [dashboardButton],
    ]);
  }

  private setupHandlers(): void {
    // ── Command: /start ────────────────────────────────────────────────────
    this.bot.command('start', async (ctx) => {
      const tgId = String(ctx.from?.id);
      const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);

      if (!emp) {
        await this.replyUnlinkedTelegram(ctx, tgId);
        return;
      }

      const groupLabel = emp.department ? ` • ${emp.department}` : '';
      await this.replyPrivately(
        ctx,
        `👋 *Welcome to AttendanceAI!*\n\n` +
        `👤 *Employee:* *${emp.name}* (\`${emp.employeeCode}\`${groupLabel})\n` +
        `🆔 *Telegram ID:* \`${tgId}\`\n\n` +
        `Web sign-in uses your *Employee Code* (\`${emp.employeeCode}\`) and the *Passkey* set by your Administrator.\n` +
        `🎙️ *AI Database Analyst:* Send any *voice or text question* in Malayalam, English, or Manglish here to query attendance & workforce analytics (see /help).\n\n` +
        `👇 *Use the buttons below to check status, log breaks, or open the dashboard:*`,
        { parse_mode: 'Markdown', ...this.getMainKeyboard() }
      );

      await this.replyPrivately(ctx, `⚡ *Quick Actions:*`, {
        parse_mode: 'Markdown',
        ...this.getPunchInlineKeyboard(),
      });
    });

    // ── AI Voice Database Analyst Commands ─────────────────────────────────
    this.bot.command('help', async (ctx) => {
      await this.analystHandler.handleHelp(ctx);
    });

    this.bot.command(['aistatus', 'dbstatus'], async (ctx) => {
      await this.analystHandler.handleAiStatus(ctx);
    });

    this.bot.command('language', async (ctx) => {
      const msgText = (ctx.message as Message.TextMessage)?.text || '';
      const arg = msgText.replace(/^\/language(?:@\w+)?\s*/i, '').trim();
      await this.analystHandler.handleLanguage(ctx, arg);
    });

    this.bot.command('voice', async (ctx) => {
      const msgText = (ctx.message as Message.TextMessage)?.text || '';
      const arg = msgText.replace(/^\/voice(?:@\w+)?\s*/i, '').trim() || 'both';
      await this.analystHandler.handleVoiceMode(ctx, arg);
    });

    this.bot.command('text', async (ctx) => {
      await this.analystHandler.handleVoiceMode(ctx, 'text');
    });

    this.bot.command(['dbsummary', 'analyst_summary'], async (ctx) => {
      await this.analystHandler.handleInsights(ctx, 'overview');
    });

    this.bot.command('insights', async (ctx) => {
      await this.analystHandler.handleInsights(ctx, 'insights');
    });

    this.bot.command('reset', async (ctx) => {
      await this.analystHandler.handleReset(ctx);
    });

    this.bot.command('ask', async (ctx) => {
      const msgText = (ctx.message as Message.TextMessage)?.text || '';
      const question = msgText.replace(/^\/ask(?:@\w+)?\s*/i, '').trim();
      await this.analystHandler.handleTextQuestion(ctx, question);
    });

    this.bot.action('analyst_lang_ml', async (ctx) => {
      await ctx.answerCbQuery();
      await this.analystHandler.handleLanguageCallback(ctx, 'ml-IN');
    });
    this.bot.action('analyst_lang_en', async (ctx) => {
      await ctx.answerCbQuery();
      await this.analystHandler.handleLanguageCallback(ctx, 'en-IN');
    });
    this.bot.action('analyst_lang_auto', async (ctx) => {
      await ctx.answerCbQuery();
      await this.analystHandler.handleLanguageCallback(ctx, 'auto');
    });
    this.bot.action('analyst_mode_both', async (ctx) => {
      await ctx.answerCbQuery();
      await this.analystHandler.handleModeCallback(ctx, 'both');
    });
    this.bot.action('analyst_mode_voice', async (ctx) => {
      await ctx.answerCbQuery();
      await this.analystHandler.handleModeCallback(ctx, 'voice');
    });
    this.bot.action('analyst_mode_text', async (ctx) => {
      await ctx.answerCbQuery();
      await this.analystHandler.handleModeCallback(ctx, 'text');
    });

    // ── Command: /punch, /menu ─────────────────────────────────────────────
    this.bot.command(['punch', 'menu'], async (ctx) => {
      await this.replyPrivately(ctx, `⏱ *Attendance Quick Menu:*`, {
        parse_mode: 'Markdown',
        ...this.getPunchInlineKeyboard(),
      });
    });

    // ── Command: /app, /webapp, /dashboard ────────────────────────────────
    this.bot.command(['app', 'webapp', 'dashboard'], async (ctx) => {
      await this.replyDashboardLink(ctx);
    });

    // ── Command: /groupid, /chatid ─────────────────────────────────────────
    this.bot.command(['groupid', 'chatid'], async (ctx) => {
      if (!ctx.chat) return;
      const chatIdStr = String(ctx.chat.id);
      const allowed = ctx.chat.type === 'private' ? true : this.isAllowedGroup(chatIdStr);
      await this.replyPrivately(
        ctx,
        `🆔 *Chat ID:* \`${chatIdStr}\`\n` +
        `💬 *Chat Type:* \`${ctx.chat.type}\`\n` +
        `📋 *Group Attendance Allowed:* ${
          allowed
            ? '✅ Yes'
            : `❌ No — add \`${chatIdStr}\` to \`TELEGRAM_ALLOWED_GROUP_IDS\` on Render (or leave it empty)`
        }`,
        { parse_mode: 'Markdown' }
      );
    });

    // ── Command: /id, /whoami, /myid ───────────────────────────────────────
    this.bot.command(['id', 'whoami', 'myid'], async (ctx) => {
      const tgId = String(ctx.from?.id);
      const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);
      if (!emp) {
        await this.replyUnlinkedTelegram(ctx, tgId);
        return;
      }

      const usualIn = emp.users?.[0]?.usualTimeIn || emp.workSchedules?.find((s) => s.isWorkday)?.scheduledInTime || '09:00';
      const usualOut = emp.users?.[0]?.usualTimeOut || emp.workSchedules?.find((s) => s.isWorkday)?.scheduledOutTime || '18:00';

      await this.replyPrivately(
        ctx,
        `🆔 *Your Telegram ID:* \`${tgId}\`\n` +
        `👤 *Username:* ${ctx.from?.username ? '@' + ctx.from.username : 'None'}\n` +
        `📋 *Account:* ✅ *${emp.name}* (\`${emp.employeeCode}\`)\n` +
        `🏷 *Group:* ${emp.department || 'General'}\n` +
        `⏰ *Usual Hours:* ${usualIn} - ${usualOut}`,
        { parse_mode: 'Markdown' }
      );
    });

    // ── Command: /login, /code, /otp ───────────────────────────────────────
    this.bot.command(['login', 'code', 'otp'], async (ctx) => {
      await this.handleLoginCodeRequest(ctx);
    });

    // ── Command: /status, /mystats ─────────────────────────────────────────
    this.bot.command(['status', 'mystats', 'today'], async (ctx) => {
      await this.handleStatusRequest(ctx);
    });

    // ── Command: /digest, /summary (Admin only or Company Summary) ──────────
    this.bot.command(['digest', 'summary'], async (ctx) => {
      const text = await this.alertsService.getDailyDigest(new Date());
      await this.replyPrivately(ctx, text, { parse_mode: 'Markdown' });
    });

    // ── Command: /regularize ───────────────────────────────────────────────
    this.bot.command('regularize', async (ctx) => {
      await this.handleRegularizeCommand(ctx);
    });

    // ── Inline Button Action Handlers ──────────────────────────────────────
    this.bot.action('action_break_start', async (ctx) => {
      await ctx.answerCbQuery();
      await this.recordDirectEvent(ctx, AttendanceEventType.BREAK_START, '☕ *Break Started!* Take a rest.');
    });

    this.bot.action('action_break_end', async (ctx) => {
      await ctx.answerCbQuery();
      await this.recordDirectEvent(ctx, AttendanceEventType.BREAK_END, '🔙 *Break Ended!* Welcome back to work.');
    });

    this.bot.action('action_status', async (ctx) => {
      await ctx.answerCbQuery();
      await this.handleStatusRequest(ctx);
    });

    this.bot.action('action_prompt_regularize', async (ctx) => {
      await ctx.answerCbQuery();
      const today = toISODateString(toDateOnly(new Date()));
      await this.replyPrivately(
        ctx,
        `📝 *How to Request Regularization*\n\n` +
        `Send a command in the following format:\n` +
        `\`/regularize ${today} 09:00 18:00 Forgot punch due to power cut\`\n\n` +
        `Format: \`/regularize <YYYY-MM-DD> <IN_TIME> <OUT_TIME> <REASON>\`\n` +
        `Once submitted, admins will receive a 1-click approval notification!`,
        { parse_mode: 'Markdown' }
      );
    });

    this.bot.action('action_open_dashboard', async (ctx) => {
      await ctx.answerCbQuery();
      await this.replyDashboardLink(ctx);
    });

    // ── 1-Click Admin Approvals for Regularization ──────────────────────────
    this.bot.action(/^appr_reg_(.+)$/, async (ctx) => {
      const regId = ctx.match[1];
      await this.handleAdminRegularizationDecision(ctx, regId, true);
    });

    this.bot.action(/^rejc_reg_(.+)$/, async (ctx) => {
      const regId = ctx.match[1];
      await this.handleAdminRegularizationDecision(ctx, regId, false);
    });

    // ── Contact Sharing Handler (Updates phone only for already-linked employee) ──
    this.bot.on('contact', async (ctx) => {
      const contact = ctx.message.contact;
      const tgId = String(ctx.from?.id || '');
      if (!contact?.phone_number || !tgId) return;

      if (!contact.user_id || String(contact.user_id) !== tgId) {
        await this.replyPrivately(
          ctx,
          `⚠️ Please share your own Telegram contact card.`,
          { parse_mode: 'Markdown' }
        );
        return;
      }

      const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);
      if (!emp) {
        await this.replyUnlinkedTelegram(ctx, tgId);
        return;
      }

      await prisma.employee.update({
        where: { id: emp.id },
        data: { phone: contact.phone_number },
      });

      await this.replyPrivately(
        ctx,
        `✅ *Phone Number Updated!*\n\n` +
        `📱 *Phone:* \`${contact.phone_number}\`\n` +
        `👤 *Employee:* *${emp.name}* (\`${emp.employeeCode}\`)`,
        { parse_mode: 'Markdown', ...this.getMainKeyboard() }
      );
    });

    // ── Location Check-in Handler ──────────────────────────────────────────
    this.bot.on('location', async (ctx) => {
      const loc = ctx.message.location;
      const tgId = String(ctx.from?.id);
      const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);

      if (!emp) {
        await this.replyUnlinkedTelegram(ctx, tgId);
        return;
      }

      const now = new Date();
      const eventDate = toDateOnly(now);
      const wallClockTime = toBusinessWallClockDate(now);

      await prisma.attendanceEvent.create({
        data: {
          employeeId: emp.id,
          eventType: AttendanceEventType.CHECK_IN,
          eventTime: wallClockTime,
          eventDate,
          latitude: loc.latitude,
          longitude: loc.longitude,
          note: `Location verification: ${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}`,
        },
      });

      await this.calculator.calculateDailyRecord(emp.id, eventDate);

      await this.replyPrivately(
        ctx,
        `📍 *Location Check-In Recorded!*\n\n` +
        `👤 Employee: *${emp.name}*\n` +
        `⏰ Time: *${this.formatWallClockTime(wallClockTime)}*\n` +
        `🗺 Coordinates: \`${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}\`\n` +
        `Status: Verified at location ✅`,
        { parse_mode: 'Markdown' }
      );
    });

    // ── Photo Check-in Handler ─────────────────────────────────────────────
    this.bot.on('photo', async (ctx) => {
      const photo = ctx.message.photo[ctx.message.photo.length - 1]; // Highest resolution
      const caption = (ctx.message as any).caption || 'Photo Check-In';
      const tgId = String(ctx.from?.id);
      const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);

      if (!emp) {
        await this.replyUnlinkedTelegram(ctx, tgId);
        return;
      }

      const now = new Date();
      const eventDate = toDateOnly(now);
      const wallClockTime = toBusinessWallClockDate(now);

      await prisma.attendanceEvent.create({
        data: {
          employeeId: emp.id,
          eventType: AttendanceEventType.CHECK_IN,
          eventTime: wallClockTime,
          eventDate,
          photoUrl: `telegram_file:${photo.file_id}`,
          note: `Photo verified: ${caption}`,
        },
      });

      await this.calculator.calculateDailyRecord(emp.id, eventDate);

      await this.replyPrivately(
        ctx,
        `📸 *Photo Check-In Captured!*\n\n` +
        `👤 Employee: *${emp.name}*\n` +
        `⏰ Time: *${this.formatWallClockTime(wallClockTime)}*\n` +
        `Photo ID: \`${photo.file_id.slice(0, 16)}...\`\n` +
        `Your visual attendance verification has been recorded! ✅`,
        { parse_mode: 'Markdown' }
      );
    });

    // ── Bot Added / Promoted in Group Handler (DM only, never posts in group) ──
    this.bot.on('my_chat_member', async (ctx) => {
      const update = ctx.myChatMember;
      if (!update?.chat || update.chat.type === 'private') return;
      const newStatus = update.new_chat_member?.status;
      const chatIdStr = String(update.chat.id);
      logger.info(`Bot membership updated in group ${chatIdStr}: ${newStatus}`);
      if ((newStatus === 'member' || newStatus === 'administrator') && update.from?.id) {
        const allowed = this.isAllowedGroup(chatIdStr);
        await this.sendDirectMessage(
          update.from.id,
          `🤖 *AttendanceAI Bot Connected to Group!*\n\n` +
          `🆔 *Group Chat ID:* \`${chatIdStr}\`\n` +
          `📋 *Status:* ${
            allowed
              ? '✅ Ready to record Clock In / Clock Out messages silently from the group and send confirmations here in DM.'
              : `⚠️ Group ID \`${chatIdStr}\` is not in \`TELEGRAM_ALLOWED_GROUP_IDS\` on Render — add it or clear that env var.`
          }`,
          { parse_mode: 'Markdown' }
        );
      }
    });

    // ── Voice Messages (AI Database Analyst) ──────────────────────────────
    this.bot.on('voice', async (ctx) => {
      await this.analystHandler.handleVoiceMessage(ctx);
    });

    // ── Text Messages (Group & Private) ────────────────────────────────────
    this.bot.on('text', async (ctx) => {
      await this.handleTextMessage(ctx);
    });

    // Ignore edits to already-PARSED attendance logs to preserve audit trail,
    // while allowing typo corrections on unresolved (REVIEW/IGNORED/FAILED) messages.
    this.bot.on('edited_message', async (ctx) => {
      const msg = ctx.editedMessage as Message.TextMessage;
      if (!msg?.text || !ctx.chat) return;
      if (ctx.chat.type !== 'private' && !this.isAllowedGroup(ctx.chat.id)) return;

      const chatIdStr = String(ctx.chat.id);
      const existing = await prisma.telegramMessage.findUnique({
        where: { chatId_messageId: { chatId: chatIdStr, messageId: msg.message_id } },
      });

      if (existing?.parseStatus === ParseStatus.PARSED) {
        logger.info(`Edited Telegram message ${msg.message_id} ignored to preserve attendance audit`);
        return;
      }

      if (ctx.chat.type !== 'private') {
        await this.processMessage(msg, ctx.chat.id, existing);
      }
    });

    this.bot.catch((err, _ctx) => {
      logger.error('Telegram bot error:', err);
    });
  }

  private formatWallClockTime(wallClockDate: Date): string {
    const h24 = wallClockDate.getUTCHours();
    const mins = wallClockDate.getUTCMinutes();
    const period = h24 >= 12 ? 'PM' : 'AM';
    const h12 = h24 % 12 || 12;
    return `${String(h12).padStart(2, '0')}:${String(mins).padStart(2, '0')} ${period}`;
  }

  private formatAttendanceDisplayTime(timeText: string | undefined, messageDate: Date): string {
    if (timeText) {
      const m = timeText.match(/^(\d{1,2}):(\d{2})$/);
      if (m) {
        const h24 = parseInt(m[1], 10);
        const mins = m[2];
        const period = h24 >= 12 ? 'PM' : 'AM';
        const h12 = h24 % 12 || 12;
        return `${String(h12).padStart(2, '0')}:${mins} ${period}`;
      }
      return timeText;
    }
    return this.formatWallClockTime(toBusinessWallClockDate(messageDate));
  }

  /**
   * Record direct attendance event triggered via button or private chat text.
   */
  private async recordDirectEvent(
    ctx: Context,
    eventType: AttendanceEventType,
    successHeadline: string
  ): Promise<void> {
    const tgId = String(ctx.from?.id);
    const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);

    if (!emp) {
      await this.replyUnlinkedTelegram(ctx, tgId);
      return;
    }

    const now = new Date();
    const eventDate = toDateOnly(now);
    const wallClockTime = toBusinessWallClockDate(now);

    await prisma.attendanceEvent.create({
      data: {
        employeeId: emp.id,
        eventType,
        eventTime: wallClockTime,
        eventDate,
        isManual: false,
        note: `Recorded directly via Telegram interactive action`,
      },
    });

    await this.calculator.calculateDailyRecord(emp.id, eventDate);
    const record = await prisma.attendanceRecord.findUnique({
      where: { employeeId_date: { employeeId: emp.id, date: eventDate } },
    });

    const timeStr = this.formatWallClockTime(wallClockTime);
    const dateStr = toISODateString(eventDate);

    let extraDetails = '';
    if (eventType === AttendanceEventType.CHECK_OUT && record?.workingMinutes) {
      const hrs = Math.floor(record.workingMinutes / 60);
      const mins = record.workingMinutes % 60;
      extraDetails = `\n⏱ *Total Work Today:* ${hrs}h ${mins}m`;
    }

    await this.replyPrivately(
      ctx,
      `${successHeadline}\n\n` +
      `👤 Employee: *${emp.name}* (\`${emp.employeeCode}\`)\n` +
      `⏰ Time: *${timeStr}*\n` +
      `📅 Date: *${dateStr}*` +
      extraDetails,
      { parse_mode: 'Markdown' }
    );
  }

  /**
   * Handle user status check.
   */
  private async handleStatusRequest(ctx: Context): Promise<void> {
    const tgId = String(ctx.from?.id);
    const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);

    if (!emp) {
      await this.replyUnlinkedTelegram(ctx, tgId);
      return;
    }

    const today = toDateOnly(new Date());
    await this.calculator.ensureDailyRecords(today);
    const [record, dbHealth] = await Promise.all([
      prisma.attendanceRecord.findUnique({
        where: { employeeId_date: { employeeId: emp.id, date: today } },
      }),
      checkReadOnlyHealth(),
    ]);

    const formatT = (d?: Date | null) =>
      d ? this.formatWallClockTime(new Date(d)) : '—';

    const workingH = record?.workingMinutes
      ? `${Math.floor(record.workingMinutes / 60)}h ${record.workingMinutes % 60}m`
      : '0m';

    const usualIn = emp.users?.[0]?.usualTimeIn || emp.workSchedules?.find((s) => s.isWorkday)?.scheduledInTime || '09:00';
    const usualOut = emp.users?.[0]?.usualTimeOut || emp.workSchedules?.find((s) => s.isWorkday)?.scheduledOutTime || '18:00';
    const aiReady = Boolean(config.gemini.apiKey);

    await this.replyPrivately(
      ctx,
      `📊 *Today's Attendance Status — ${toISODateString(today)}*\n\n` +
      `👤 *${emp.name}* (\`${emp.employeeCode}\`)\n` +
      `📌 *Status:* *${record?.status || 'PENDING'}*\n` +
      `🟢 *Check In:* ${formatT(record?.firstCheckIn)}\n` +
      `🔴 *Check Out:* ${formatT(record?.lastCheckOut)}\n` +
      `⏱ *Working Hours:* ${workingH}\n` +
      `⏰ *Late Minutes:* ${record?.lateMinutes || 0}m\n` +
      `⚙️ *Scheduled Hours:* ${usualIn} - ${usualOut}\n\n` +
      `🤖 *AI Voice Analyst:* ${aiReady ? '🟢 Ready' : '⚪ No Key'} | *Read-Only DB:* ${dbHealth.ok ? `🟢 Connected (${dbHealth.latencyMs}ms)` : '🔴 Unreachable'}`,
      { parse_mode: 'Markdown' }
    );
  }

  /**
   * Handle legacy /login, /code, /otp requests cleanly.
   */
  private async handleLoginCodeRequest(ctx: Context): Promise<void> {
    const frontendUrl = this.getFrontendUrl();
    await this.replyPrivately(
      ctx,
      `🔐 *Web Portal Sign-In Updated*\n\n` +
      `Telegram OTP login is disabled. Sign in on the web portal using your *Employee Code* and *Short Passkey* created by your Administrator.\n\n` +
      `🌐 Portal: ${frontendUrl}/login`,
      { parse_mode: 'Markdown' }
    );
  }

  /**
   * Handle user submitting regularization request via command.
   */
  private async handleRegularizeCommand(ctx: Context): Promise<void> {
    const msg = ctx.message as Message.TextMessage;
    const text = msg?.text || '';
    const parts = text.split(/\s+/).slice(1); // strip command

    if (parts.length < 3) {
      const today = toISODateString(toDateOnly(new Date()));
      await this.replyPrivately(
        ctx,
        `📝 *Usage for Attendance Regularization:*\n\n` +
        `\`/regularize <YYYY-MM-DD> <IN_TIME> <OUT_TIME> <REASON>\`\n\n` +
        `*Example:*\n` +
        `\`/regularize ${today} 09:00 18:00 Forgot punch due to power glitch\`\n\n` +
        `Admins will receive an instant 1-click approval prompt on Telegram.`,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const dateStr = parts[0];
    const inTime = parts[1];
    let outTime: string | null = null;
    let reason = '';

    if (parts.length >= 4 && /^([01]\d|2[0-3]):[0-5]\d$/.test(parts[2])) {
      outTime = parts[2];
      reason = parts.slice(3).join(' ');
    } else {
      reason = parts.slice(2).join(' ');
    }

    const targetDate = toDateOnly(new Date(dateStr));
    const tgId = String(ctx.from?.id);
    const emp = await this.resolveLinkedEmployee(tgId, ctx.from?.username);

    if (!emp) {
      await this.replyUnlinkedTelegram(ctx, tgId);
      return;
    }

    const [inHours, inMins] = inTime.split(':').map(Number);
    const reqIn = new Date(targetDate);
    reqIn.setUTCHours(inHours, inMins, 0, 0);

    let reqOut: Date | null = null;
    if (outTime) {
      const [outHours, outMins] = outTime.split(':').map(Number);
      reqOut = new Date(targetDate);
      reqOut.setUTCHours(outHours, outMins, 0, 0);
    }

    const req = await prisma.regularizationRequest.create({
      data: {
        employeeId: emp.id,
        date: targetDate,
        requestedIn: reqIn,
        requestedOut: reqOut,
        reason,
        status: RegularizationStatus.PENDING,
      },
    });

    await this.replyPrivately(
      ctx,
      `✅ *Regularization Request Submitted!*\n\n` +
      `📅 Date: *${dateStr}*\n` +
      `⏰ Requested In: *${inTime}* ${outTime ? `| Out: *${outTime}*` : ''}\n` +
      `📝 Reason: _${reason}_\n\n` +
      `⏳ Awaiting administrator approval. You will receive a notification once reviewed.`,
      { parse_mode: 'Markdown' }
    );

    // Notify admins via Telegram with 1-click buttons
    await this.notifyAdminsForRegularization(req.id, emp, dateStr, inTime, outTime, reason);
  }

  /**
   * Broadcast regularization request to all Admins with 1-click inline buttons.
   */
  public async notifyAdminsForRegularization(
    regId: string,
    emp: { id: string; name: string; employeeCode: string },
    dateStr: string,
    inTime: string,
    outTime: string | null,
    reason: string
  ): Promise<void> {
    try {
      const admins = await prisma.user.findMany({
        where: { role: 'ADMIN', telegramId: { not: null }, isActive: true },
        select: { telegramId: true, name: true },
      });

      const messageText =
        `🚨 *New Attendance Regularization Request*\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 *Employee:* ${emp.name} (\`${emp.employeeCode}\`)\n` +
        `📅 *Date:* ${dateStr}\n` +
        `⏰ *Times:* In: *${inTime}* ${outTime ? `| Out: *${outTime}*` : ''}\n` +
        `📝 *Reason:* _${reason}_\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `Click a button below to review instantly:`;

      const inlineButtons = Markup.inlineKeyboard([
        [
          Markup.button.callback('✅ Approve', `appr_reg_${regId}`),
          Markup.button.callback('❌ Reject', `rejc_reg_${regId}`),
        ],
      ]);

      for (const admin of admins) {
        if (!admin.telegramId) continue;
        await this.bot.telegram
          .sendMessage(admin.telegramId, messageText, {
            parse_mode: 'Markdown',
            ...inlineButtons,
          })
          .catch((err) => logger.warn(`Failed to notify admin ${admin.name}: ${err.message}`));
      }
    } catch (err) {
      logger.error('Failed to notify admins of regularization:', err);
    }
  }

  /**
   * Handle Admin 1-click decision (Approve / Reject) in Telegram.
   */
  private async handleAdminRegularizationDecision(
    ctx: Context,
    regId: string,
    isApprove: boolean
  ): Promise<void> {
    await ctx.answerCbQuery();
    const adminTgId = String(ctx.from?.id);
    const adminUser = await prisma.user.findUnique({
      where: { telegramId: adminTgId },
    });

    if (!adminUser || (adminUser.role !== 'ADMIN' && adminUser.role !== 'MANAGER')) {
      await this.replyPrivately(ctx, '⚠️ Only administrators can approve or reject attendance regularizations.');
      return;
    }

    const reg = await prisma.regularizationRequest.findUnique({
      where: { id: regId },
      include: { employee: true },
    });

    if (!reg) {
      await this.replyPrivately(ctx, '⚠️ Regularization request not found.');
      return;
    }

    if (reg.status !== RegularizationStatus.PENDING) {
      await this.replyPrivately(ctx, `ℹ️ This request has already been ${reg.status}.`);
      return;
    }

    const newStatus = isApprove ? RegularizationStatus.APPROVED : RegularizationStatus.REJECTED;
    await prisma.regularizationRequest.update({
      where: { id: regId },
      data: {
        status: newStatus,
        reviewedBy: adminUser.name,
        reviewedAt: new Date(),
      },
    });

    const dateStr = toISODateString(reg.date);

    if (isApprove) {
      // Ingest attendance events
      if (reg.requestedIn) {
        await prisma.attendanceEvent.create({
          data: {
            employeeId: reg.employeeId,
            eventType: AttendanceEventType.CHECK_IN,
            eventTime: reg.requestedIn,
            eventDate: reg.date,
            isManual: true,
            note: `Regularized by admin (${adminUser.name}): ${reg.reason}`,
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
            note: `Regularized by admin (${adminUser.name}): ${reg.reason}`,
          },
        });
      }

      await this.calculator.calculateDailyRecord(reg.employeeId, reg.date);

      // Edit admin message
      await ctx.editMessageText(
        `✅ *Regularization APPROVED*\n\n` +
        `👤 Employee: *${reg.employee.name}* (\`${reg.employee.employeeCode}\`)\n` +
        `📅 Date: *${dateStr}*\n` +
        `✍️ Approved By: *${adminUser.name}*\n` +
        `Records have been updated and recalculated successfully!`,
        { parse_mode: 'Markdown' }
      ).catch(() => {});

      // Notify employee
      if (reg.employee.telegramId) {
        await this.bot.telegram.sendMessage(
          reg.employee.telegramId,
          `🎉 *Regularization Approved!*\n\n` +
          `Your attendance correction request for *${dateStr}* has been *APPROVED* by ${adminUser.name}.\n` +
          `Your attendance records have been updated!`,
          { parse_mode: 'Markdown' }
        ).catch(() => {});
      }
    } else {
      // Edit admin message
      await ctx.editMessageText(
        `❌ *Regularization REJECTED*\n\n` +
        `👤 Employee: *${reg.employee.name}* (\`${reg.employee.employeeCode}\`)\n` +
        `📅 Date: *${dateStr}*\n` +
        `✍️ Reviewed By: *${adminUser.name}*`,
        { parse_mode: 'Markdown' }
      ).catch(() => {});

      // Notify employee
      if (reg.employee.telegramId) {
        await this.bot.telegram.sendMessage(
          reg.employee.telegramId,
          `⚠️ *Regularization Rejected*\n\n` +
          `Your attendance correction request for *${dateStr}* was not approved. Please speak to your manager.`,
          { parse_mode: 'Markdown' }
        ).catch(() => {});
      }
    }
  }

  /**
   * Handle text messages.
   */
  private async handleTextMessage(ctx: Context): Promise<void> {
    const msg = ctx.message as Message.TextMessage;
    if (!msg?.text) return;
    if (!ctx.chat) return;

    // Direct private chat with bot
    if (ctx.chat.type === 'private') {
      const lower = msg.text.trim().toLowerCase();

      // Quick keyboard button clicks
      if (lower === '☕ start break' || lower === '☕ break' || lower === 'break') {
        await this.recordDirectEvent(ctx, AttendanceEventType.BREAK_START, '☕ *Break Started!*');
        return;
      }
      if (lower === '🔙 end break' || lower === 'end break') {
        await this.recordDirectEvent(ctx, AttendanceEventType.BREAK_END, '🔙 *Break Ended!*');
        return;
      }
      if (lower === '📊 my status' || lower === '📊 status' || lower === 'my status') {
        await this.handleStatusRequest(ctx);
        return;
      }
      if (lower === '📝 regularize') {
        const today = toISODateString(toDateOnly(new Date()));
        await ctx.reply(
          `📝 *Request Regularization:*\n\n` +
          `Send: \`/regularize ${today} 09:00 18:00 <Reason>\``,
          { parse_mode: 'Markdown' }
        );
        return;
      }
      if (lower === '🔐 login code' || ['login', 'code', 'otp', 'passcode'].includes(lower)) {
        await this.handleLoginCodeRequest(ctx);
        return;
      }
      if (lower === '🌐 open dashboard' || lower === 'dashboard' || lower === 'webapp') {
        await this.replyDashboardLink(ctx);
        return;
      }

      // Parse natural-language time in / out / leave messages sent directly in private chat
      const messageDate = new Date(msg.date * 1000);
      const tgId = String(msg.from?.id ?? 'unknown');
      const privateEmployee = await this.resolveLinkedEmployee(tgId, msg.from?.username);
      const parseContext = privateEmployee
        ? await buildAttendanceParseContext(
            privateEmployee.id,
            messageDate,
            privateEmployee.workSchedules
          )
        : undefined;
      const aiResult = await this.aiParser.parseMessage(msg.text, messageDate, parseContext);
      if (aiResult.isAttendanceMessage && aiResult.eventType !== AttendanceEventType.UNKNOWN) {
        await this.handlePrivateAttendanceText(ctx, msg, aiResult, privateEmployee);
        return;
      }

      if (/^(?:hi|hello|hey|menu|namaskaram|namaste)[!.?\s]*$/i.test(msg.text.trim())) {
        await ctx.reply(
          `👋 *Hello! Welcome to AttendanceAI.*\n\n` +
          `Ask me any *voice or text question* about the database (Malayalam, English, or Manglish), use /help, or tap a quick button below:`,
          { parse_mode: 'Markdown', ...this.getMainKeyboard() }
        );
        return;
      }

      await this.analystHandler.handleTextQuestion(ctx, msg.text);
      return;
    }

    // Group chat
    if (!this.isAllowedGroup(ctx.chat.id)) {
      logger.warn(
        `Message from disallowed group ${ctx.chat.id}, skipping (allowed: ${config.telegram.allowedGroupIds.join(',')})`
      );
      return;
    }
    await this.processMessage(msg, ctx.chat.id);
  }

  private async handlePrivateAttendanceText(
    ctx: Context,
    msg: Message.TextMessage,
    aiResult: AiParseResult,
    resolvedEmployee?: Awaited<ReturnType<TelegramBotService['resolveLinkedEmployee']>>
  ): Promise<void> {
    const chatIdStr = String(msg.chat.id);
    const tgId = String(msg.from?.id ?? 'unknown');
    const employee =
      resolvedEmployee !== undefined
        ? resolvedEmployee
        : await this.resolveLinkedEmployee(tgId, msg.from?.username);
    if (!employee) {
      await this.replyUnlinkedTelegram(ctx, tgId);
      return;
    }

    const existing = await prisma.telegramMessage.findUnique({
      where: { chatId_messageId: { chatId: chatIdStr, messageId: msg.message_id } },
    });
    if (existing) return;

    const messageDate = new Date(msg.date * 1000);
    const telegramMessage = await prisma.telegramMessage.create({
      data: {
        messageId: msg.message_id,
        chatId: chatIdStr,
        telegramUserId: tgId,
        username: msg.from?.username,
        firstName: msg.from?.first_name,
        lastName: msg.from?.last_name,
        text: msg.text,
        messageDate,
        parseStatus: ParseStatus.PARSED,
        employeeId: employee.id,
      },
    });

    await this.ingestion.ingestFromAiResult({
      employee,
      telegramMessageId: telegramMessage.id,
      aiResult,
      messageDate,
    });

    const displayTime = this.formatAttendanceDisplayTime(aiResult.timeText, messageDate);
    await ctx.reply(
      `✅ *${aiResult.eventType.replace(/_/g, ' ')} Recorded!*\n\n` +
      `👤 Employee: *${employee.name}* (\`${employee.employeeCode}\`)\n` +
      `⏰ Time: *${displayTime}*\n` +
      `📅 Date: *${toISODateString(toDateOnly(messageDate))}*`,
      { parse_mode: 'Markdown' }
    );
  }

  private async processMessage(
    msg: Message.TextMessage,
    chatId: number,
    existingOverride?: { id: string; parseStatus: string } | null
  ): Promise<void> {
    const chatIdStr = String(chatId);
    const telegramUserId = String(msg.from?.id ?? 'unknown');
    const messageDate = new Date(msg.date * 1000);
    const fullName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').trim();

    // Deduplication check (unless recovering a previously non-PARSED message after edit)
    const existing =
      existingOverride !== undefined
        ? existingOverride
        : await prisma.telegramMessage.findUnique({
            where: { chatId_messageId: { chatId: chatIdStr, messageId: msg.message_id } },
          });

    if (existing && existingOverride === undefined) {
      logger.debug(`Duplicate message ${msg.message_id} from chat ${chatIdStr}, skipping`);
      return;
    }

    // Check whether the user prefixed their Employee Code (e.g. "EMP001 clock in 9:00")
    const NON_CODE_KEYWORDS = new Set([
      'in', 'out', 'time', 'timein', 'timeout', 'tim', 'tym', 't',
      'clock', 'clockin', 'clocked', 'clockout',
      'check', 'checkin', 'checked', 'checkout', 'punch', 'punchin', 'punched', 'punchout',
      'login', 'logout', 'start', 'started', 'done',
      'today', 'early', 'late', 'permission', 'need', 'leaving', 'on',
      'taking', 'sick', 'emergency', 'annual', 'good', 'morning', 'gm', 'off',
      'reming', 'rem', 'remaining',
    ]);
    const trimmedText = msg.text.trim();
    const firstSpaceIdx = trimmedText.search(/\s+/);
    const firstToken = firstSpaceIdx > 0 ? trimmedText.slice(0, firstSpaceIdx) : '';
    const restText = firstSpaceIdx > 0 ? trimmedText.slice(firstSpaceIdx).trim() : '';
    const candidateCode =
      firstToken &&
      restText &&
      !firstToken.startsWith('@') &&
      !NON_CODE_KEYWORDS.has(firstToken.toLowerCase()) &&
      /^[a-z0-9_-]{2,20}$/i.test(firstToken)
        ? firstToken
        : undefined;

    // Find matching active employee created by Admin
    const employee = await this.resolveLinkedEmployee(
      telegramUserId,
      msg.from?.username,
      fullName,
      candidateCode
    );

    const textForParser =
      candidateCode && employee?.employeeCode.toLowerCase() === candidateCode.toLowerCase()
        ? restText
        : trimmedText;

    const parseContext = employee
      ? await buildAttendanceParseContext(employee.id, messageDate, employee.workSchedules)
      : undefined;

    // AI Parse (deterministic rule-based first, Gemini AI fallback)
    logger.info(`Processing group ${chatIdStr} message ${msg.message_id} from user ${telegramUserId}: "${trimmedText}"`);
    const aiResult = await this.aiParser.parseMessage(textForParser, messageDate, parseContext);

    let parseStatus: ParseStatus = ParseStatus.IGNORED;
    if (aiResult.isAttendanceMessage) {
      if (employee && aiResult.eventType !== 'UNKNOWN' && aiResult.confidence >= config.attendance.aiConfidenceThreshold) {
        parseStatus = ParseStatus.PARSED;
      } else {
        parseStatus = ParseStatus.REVIEW;
      }
    }

    // Store or update raw Telegram message
    const telegramMessage = existing
      ? await prisma.telegramMessage.update({
          where: { id: existing.id },
          data: {
            text: msg.text,
            parseStatus,
            employeeId: employee?.id,
          },
        })
      : await prisma.telegramMessage.create({
          data: {
            messageId: msg.message_id,
            chatId: chatIdStr,
            telegramUserId,
            username: msg.from?.username,
            firstName: msg.from?.first_name,
            lastName: msg.from?.last_name,
            text: msg.text,
            messageDate,
            parseStatus,
            employeeId: employee?.id,
          },
        });

    if (!aiResult.isAttendanceMessage) return;

    if (parseStatus === ParseStatus.REVIEW) {
      await prisma.aiReviewQueue.upsert({
        where: { telegramMessageId: telegramMessage.id },
        create: {
          telegramMessageId: telegramMessage.id,
          rawText: msg.text,
          aiResponseJson: aiResult as any,
          aiConfidence: aiResult.confidence,
          failReason: [
            !employee ? `No employee is linked to Telegram user ${telegramUserId}` : '',
            aiResult.eventType === 'UNKNOWN' ? 'AI could not identify a valid attendance event type' : '',
            aiResult.confidence < config.attendance.aiConfidenceThreshold
              ? `Confidence ${aiResult.confidence.toFixed(2)} below threshold ${config.attendance.aiConfidenceThreshold}`
              : '',
          ].filter(Boolean).join('; '),
        },
        update: {
          rawText: msg.text,
          aiResponseJson: aiResult as any,
          aiConfidence: aiResult.confidence,
          failReason: !employee ? `No employee is linked to Telegram user ${telegramUserId}` : undefined,
        },
      });

      if (!employee) {
        await this.sendDirectMessage(
          telegramUserId,
          `📝 Attendance message saved for Admin review — Telegram ID \`${telegramUserId}\` is not linked to an employee yet.\n` +
          `Ask your Admin to add your Telegram ID or start your message with your Employee Code (e.g. \`EMP001 clock in 9:00\`).`,
          { parse_mode: 'Markdown' }
        );
      }
      return;
    }

    if (existing) {
      await prisma.aiReviewQueue.updateMany({
        where: { telegramMessageId: telegramMessage.id, status: ReviewStatus.PENDING },
        data: {
          status: ReviewStatus.AUTO_APPROVED,
          reviewNote: 'Auto-resolved from edited Telegram message',
          reviewedAt: new Date(),
        },
      });
    }

    if (!employee) return;

    try {
      await this.ingestion.ingestFromAiResult({
        employee,
        telegramMessageId: telegramMessage.id,
        aiResult,
        messageDate,
      });

      const displayTime = this.formatAttendanceDisplayTime(aiResult.timeText, messageDate);
      const label =
        aiResult.eventType === AttendanceEventType.CHECK_IN
          ? 'Clock In'
          : aiResult.eventType === AttendanceEventType.CHECK_OUT
            ? 'Clock Out'
            : aiResult.eventType.replace(/_/g, ' ');
      await this.sendDirectMessage(
        telegramUserId,
        `✅ *${employee.name}* (\`${employee.employeeCode}\`): *${label}* recorded (${displayTime}) for *${toISODateString(toDateOnly(messageDate))}*.`,
        { parse_mode: 'Markdown' }
      );
    } catch (error) {
      logger.error(`Failed to ingest attendance event for message ${telegramMessage.id}:`, error);
      await prisma.telegramMessage.update({
        where: { id: telegramMessage.id },
        data: { parseStatus: ParseStatus.FAILED, parseError: String(error) },
      });
    }
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    if (config.telegram.webhookUrl) {
      logger.info(`Starting Telegram bot in webhook mode: ${config.telegram.webhookUrl}`);
      try {
        await this.bot.telegram.setWebhook(
          config.telegram.webhookUrl,
          config.telegram.webhookSecret ? { secret_token: config.telegram.webhookSecret } : undefined
        );
      } catch (err) {
        logger.error('Failed to register Telegram webhook (server will remain online):', err);
      }
    } else {
      logger.info('Starting Telegram bot in polling mode');
      this.bot.launch().catch((err) => {
        logger.error('Telegram polling error (ensure no other instance is running with the same token):', err);
      });
    }
  }

  async stop(): Promise<void> {
    if (!this.isRunning) return;
    this.bot.stop('SIGTERM');
    this.isRunning = false;
    logger.info('Telegram bot stopped');
  }

  getWebhookCallback(path: string) {
    return this.bot.webhookCallback(
      path,
      config.telegram.webhookSecret ? { secretToken: config.telegram.webhookSecret } : undefined
    );
  }

  getBotInstance(): Telegraf {
    return this.bot;
  }
}

let _botService: TelegramBotService | null = null;
export function getTelegramBotService(): TelegramBotService {
  if (!_botService) _botService = new TelegramBotService();
  return _botService;
}
