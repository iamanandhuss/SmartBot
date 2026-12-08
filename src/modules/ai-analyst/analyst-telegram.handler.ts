import { Context, Markup, Telegraf } from 'telegraf';
import { Message } from 'telegraf/types';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { checkReadOnlyHealth } from '../../config/readonly-database';
import { AnalystActor } from './analyst-schema';
import {
  conversationStore,
  SupportedLanguagePreference,
  VoiceReplyMode,
} from './conversation-store';
import { GeminiDatabaseAgent } from './gemini-agent';
import {
  downloadTelegramAudioBuffer,
  validateVoiceMetadata,
  VoiceValidationError,
} from '../voice/audio-processor';
import { VoiceTranscriptionService } from '../voice/transcription.service';
import { TtsService } from '../voice/tts.service';

export interface AnalystTelegramBridge {
  bot: Telegraf;
  resolveActor: (ctx: Context) => Promise<AnalystActor | null>;
  replyUnlinked: (ctx: Context, tgId: string) => Promise<void>;
  replyPrivately: (
    ctx: Context,
    text: string,
    extra?: Parameters<Telegraf['telegram']['sendMessage']>[2]
  ) => Promise<void>;
}

export class TelegramAnalystHandler {
  private agent: GeminiDatabaseAgent;
  private transcriber: VoiceTranscriptionService;
  private tts: TtsService;

  constructor(
    private bridge: AnalystTelegramBridge,
    deps?: {
      agent?: GeminiDatabaseAgent;
      transcriber?: VoiceTranscriptionService;
      tts?: TtsService;
    }
  ) {
    this.agent = deps?.agent ?? new GeminiDatabaseAgent();
    this.transcriber = deps?.transcriber ?? new VoiceTranscriptionService();
    this.tts = deps?.tts ?? new TtsService();
  }

  /**
   * Send text safely, falling back to plain text if Markdown entities fail to parse.
   * Always honors the bot's DM-only / never-reply-in-group policy.
   */
  private async sendSafeText(ctx: Context, text: string): Promise<void> {
    const recipient = ctx.chat?.type === 'private' ? undefined : ctx.from?.id;
    const chunks = splitTelegramText(text, 3900);

    for (const chunk of chunks) {
      if (ctx.chat?.type === 'private') {
        try {
          await ctx.reply(chunk, { parse_mode: 'Markdown' });
        } catch {
          await ctx.reply(chunk).catch((err) => {
            logger.warn(`Failed sending private analyst reply: ${err?.message || err}`);
          });
        }
      } else if (recipient) {
        try {
          await this.bridge.bot.telegram.sendMessage(String(recipient), chunk, {
            parse_mode: 'Markdown',
          });
        } catch {
          await this.bridge.bot.telegram.sendMessage(String(recipient), chunk).catch((err) => {
            logger.warn(`Failed sending DM analyst reply: ${err?.message || err}`);
          });
        }
      }
    }
  }

  private async sendSafeVoice(ctx: Context, audioBuffer: Buffer): Promise<boolean> {
    try {
      const voiceInput = { source: audioBuffer, filename: 'analyst_reply.ogg' };
      if (ctx.chat?.type === 'private') {
        await ctx.replyWithVoice(voiceInput);
        return true;
      }
      if (ctx.from?.id) {
        await this.bridge.bot.telegram.sendVoice(String(ctx.from.id), voiceInput);
        return true;
      }
      return false;
    } catch (err: any) {
      logger.warn(`Failed sending Telegram voice note: ${err?.message || err}`);
      return false;
    }
  }

  private async authorizeAndCheckLimit(ctx: Context): Promise<AnalystActor | null> {
    const tgId = String(ctx.from?.id ?? 'unknown');
    const actor = await this.bridge.resolveActor(ctx);
    if (!actor) {
      await this.bridge.replyUnlinked(ctx, tgId);
      return null;
    }

    const rate = conversationStore.checkAndConsumeRateLimit(actor.telegramId);
    if (!rate.allowed) {
      await this.bridge.replyPrivately(
        ctx,
        `⏳ Rate limit reached for AI Database Analyst queries. Please wait ${rate.retryAfterSec}s before sending another question.`
      );
      return null;
    }

    return actor;
  }

  private async deliverAnalystResponse(
    ctx: Context,
    actor: AnalystActor,
    result: { replyText: string; spokenText: string; responseLanguage: 'ml-IN' | 'en-IN' },
    transcriptHeader?: string
  ): Promise<void> {
    const session = conversationStore.getOrCreateSession(actor.telegramId);
    const mode = session.replyMode;

    let voiceDelivered = false;
    if (mode === 'voice' || mode === 'both') {
      if (ctx.chat?.type === 'private') {
        await ctx.telegram.sendChatAction(ctx.chat.id, 'record_voice').catch(() => {});
      }
      const synthesized = await this.tts.synthesize(result.spokenText, result.responseLanguage);
      if (synthesized) {
        voiceDelivered = await this.sendSafeVoice(ctx, synthesized.audioBuffer);
      }
    }

    // Deliver text when configured ('both' / 'text') OR as automatic fallback if TTS/voice delivery failed
    if (mode === 'both' || mode === 'text' || !voiceDelivered) {
      const fallbackNote =
        mode === 'voice' && !voiceDelivered
          ? '\n\n_(Voice audio is temporarily unavailable; sent text response instead.)_'
          : '';
      const fullText = `${transcriptHeader ? `${transcriptHeader}\n\n` : ''}${result.replyText}${fallbackNote}`;
      await this.sendSafeText(ctx, fullText);
    }
  }

  async handleHelp(ctx: Context): Promise<void> {
    await this.bridge.replyPrivately(
      ctx,
      `🤖 *AttendanceAI & Voice Database Analyst*\n\n` +
      `You can send *text or voice messages* in *Malayalam, English, or Manglish* right here in private chat (or use \`/ask <question>\`).\n\n` +
      `*Example Questions:*\n` +
      `• "How many employees checked in today?"\n` +
      `• "Compare this month's working hours with last month"\n` +
      `• "Who has the highest overtime this month?"\n` +
      `• "ഇന്ന് എത്ര പേർ late ആയി?"\n` +
      `• "Ente attendance summary parayoo"\n\n` +
      `*Analyst Commands:*\n` +
      `• /language — Switch Malayalam / English / Auto\n` +
      `• /voice — Enable voice replies (\`/voice both\` for voice + text)\n` +
      `• /text — Switch to text-only replies\n` +
      `• /insights — Database trends & anomaly report\n` +
      `• /dbsummary — Complete database overview\n` +
      `• /aistatus — Check AI & read-only DB health\n` +
      `• /reset — Clear conversation memory\n\n` +
      `*Attendance Commands:*\n` +
      `• /status • /summary • /punch • /regularize • /app`,
      { parse_mode: 'Markdown' }
    );
  }

  async handleAiStatus(ctx: Context): Promise<void> {
    const actor = await this.bridge.resolveActor(ctx);
    if (!actor) {
      await this.bridge.replyUnlinked(ctx, String(ctx.from?.id ?? 'unknown'));
      return;
    }
    const dbHealth = await checkReadOnlyHealth();
    const session = conversationStore.getOrCreateSession(actor.telegramId);
    const hasGemini = Boolean(config.gemini.apiKey);

    await this.bridge.replyPrivately(
      ctx,
      `🩺 *AI Voice Database Analyst Status*\n\n` +
      `👤 *Authorized User:* ${actor.employeeName} (\`${actor.employeeCode}\`, *${actor.role}*)\n` +
      `🗄 *Read-Only DB:* ${dbHealth.ok ? `🟢 Connected (${dbHealth.latencyMs}ms)` : '🔴 Unavailable'}\n` +
      `🧠 *Gemini API:* ${hasGemini ? `🟢 Configured (\`${config.gemini.analystModel}\`)` : '🔴 Missing key'}\n` +
      `🎙️ *TTS Provider:* ${config.voice.ttsProvider} (\`${config.gemini.ttsModel}\`)\n` +
      `🌐 *Language:* \`${session.languagePreference}\` | *Reply Mode:* \`${session.replyMode}\`\n` +
      `💬 *Session Memory Turns:* ${session.turns.length}`,
      { parse_mode: 'Markdown' }
    );
  }

  async handleLanguage(ctx: Context, argRaw?: string): Promise<void> {
    const tgId = String(ctx.from?.id ?? 'unknown');
    const arg = (argRaw || '').trim().toLowerCase();

    if (arg === 'ml' || arg === 'ml-in' || arg === 'malayalam') {
      conversationStore.setLanguagePreference(tgId, 'ml-IN');
      await this.bridge.replyPrivately(ctx, '🌐 Language set to *Malayalam (ml-IN)*.');
      return;
    }
    if (arg === 'en' || arg === 'en-in' || arg === 'english') {
      conversationStore.setLanguagePreference(tgId, 'en-IN');
      await this.bridge.replyPrivately(ctx, '🌐 Language set to *English (en-IN)*.');
      return;
    }
    if (arg === 'auto') {
      conversationStore.setLanguagePreference(tgId, 'auto');
      await this.bridge.replyPrivately(ctx, '✨ Language set to *Auto Detect* (matches Malayalam/Manglish or English automatically).');
      return;
    }

    const session = conversationStore.getOrCreateSession(tgId);
    await this.bridge.replyPrivately(
      ctx,
      `🌐 *Select Response Language* (Current: \`${session.languagePreference}\`):`,
      {
        parse_mode: 'Markdown',
        ...Markup.inlineKeyboard([
          [
            Markup.button.callback('🇮🇳 മലയാളം (Malayalam)', 'analyst_lang_ml'),
            Markup.button.callback('🇬🇧 English', 'analyst_lang_en'),
          ],
          [Markup.button.callback('✨ Auto Detect', 'analyst_lang_auto')],
        ]),
      }
    );
  }

  async handleLanguageCallback(ctx: Context, lang: SupportedLanguagePreference): Promise<void> {
    const tgId = String(ctx.from?.id ?? 'unknown');
    conversationStore.setLanguagePreference(tgId, lang);
    const label =
      lang === 'ml-IN' ? 'Malayalam (ml-IN)' : lang === 'en-IN' ? 'English (en-IN)' : 'Auto Detect';
    await this.bridge.replyPrivately(ctx, `✅ Response language updated to *${label}*.`, {
      parse_mode: 'Markdown',
    });
  }

  async handleVoiceMode(ctx: Context, argRaw?: string): Promise<void> {
    const tgId = String(ctx.from?.id ?? 'unknown');
    const arg = (argRaw || '').trim().toLowerCase();

    let nextMode: VoiceReplyMode = 'voice';
    if (arg === 'both') nextMode = 'both';
    else if (arg === 'text') nextMode = 'text';
    else if (arg === 'menu') {
      const curr = conversationStore.getOrCreateSession(tgId).replyMode;
      await this.bridge.replyPrivately(
        ctx,
        `🔊 *Voice Reply Mode* (Current: \`${curr}\`):`,
        {
          parse_mode: 'Markdown',
          ...Markup.inlineKeyboard([
            [
              Markup.button.callback('🔊 Voice + Text', 'analyst_mode_both'),
              Markup.button.callback('🎙️ Voice Only', 'analyst_mode_voice'),
            ],
            [Markup.button.callback('💬 Text Only', 'analyst_mode_text')],
          ]),
        }
      );
      return;
    }

    conversationStore.setReplyMode(tgId, nextMode);
    const desc =
      nextMode === 'voice'
        ? '🎙️ Reply mode set to *Voice Only* (falls back to text if audio fails). Use `/voice both` or `/text` anytime.'
        : nextMode === 'both'
          ? '🔊 Reply mode set to *Voice + Text*.'
          : '💬 Reply mode set to *Text Only*.';
    await this.bridge.replyPrivately(ctx, desc, { parse_mode: 'Markdown' });
  }

  async handleModeCallback(ctx: Context, mode: VoiceReplyMode): Promise<void> {
    const tgId = String(ctx.from?.id ?? 'unknown');
    conversationStore.setReplyMode(tgId, mode);
    await this.bridge.replyPrivately(ctx, `✅ Voice reply mode set to *${mode}*.`, {
      parse_mode: 'Markdown',
    });
  }

  async handleReset(ctx: Context): Promise<void> {
    const tgId = String(ctx.from?.id ?? 'unknown');
    conversationStore.resetConversation(tgId);
    await this.bridge.replyPrivately(
      ctx,
      '🧹 *Conversation memory cleared.* You can start a fresh database question anytime.',
      { parse_mode: 'Markdown' }
    );
  }

  async handleTextQuestion(ctx: Context, questionText: string): Promise<void> {
    const cleanQ = questionText.trim();
    if (!cleanQ) {
      await this.bridge.replyPrivately(
        ctx,
        'Please include a question after `/ask`, for example: `/ask How many employees checked in today?`',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const actor = await this.authorizeAndCheckLimit(ctx);
    if (!actor) return;

    if (ctx.chat?.type === 'private') {
      await ctx.telegram.sendChatAction(ctx.chat.id, 'typing').catch(() => {});
    }

    try {
      const result = await this.agent.ask({
        actor,
        question: cleanQ,
      });
      await this.deliverAnalystResponse(ctx, actor, result);
    } catch (err: any) {
      logger.error(`AI Database Analyst text query error: ${err?.message || err}`);
      await this.bridge.replyPrivately(
        ctx,
        '⚠️ I ran into a temporary issue analyzing the database right now. Please try again in a moment.'
      );
    }
  }

  async handleInsights(ctx: Context, mode: 'overview' | 'insights'): Promise<void> {
    const actor = await this.authorizeAndCheckLimit(ctx);
    if (!actor) return;

    if (ctx.chat?.type === 'private') {
      await ctx.telegram.sendChatAction(ctx.chat.id, 'typing').catch(() => {});
    }

    const prompt =
      mode === 'overview'
        ? 'Give me a complete summary of the database for my access scope using get_database_overview and get_attendance_summary.'
        : 'Analyse the database using get_attendance_summary (with compareWithPrevious: true), detect_attendance_anomalies, and get_pending_and_missing, then explain key trends, unusual changes, and pending items cleanly.';

    try {
      const result = await this.agent.ask({
        actor,
        question: prompt,
        bypassMemoryAppend: true,
      });
      await this.deliverAnalystResponse(ctx, actor, result);
    } catch (err: any) {
      logger.error(`AI Insights error: ${err?.message || err}`);
      await this.bridge.replyPrivately(
        ctx,
        '⚠️ Could not generate database insights right now. Please try again shortly.'
      );
    }
  }

  async handleVoiceMessage(ctx: Context): Promise<void> {
    const msg = ctx.message as Message.VoiceMessage | undefined;
    if (!msg?.voice || !ctx.chat) return;

    // Never reply publicly inside groups; ignore casual team voice notes in groups
    if (ctx.chat.type !== 'private') {
      return;
    }

    const actor = await this.authorizeAndCheckLimit(ctx);
    if (!actor) return;

    let validated: { fileId: string; mimeType: string; duration: number };
    try {
      validated = validateVoiceMetadata(msg.voice);
    } catch (err) {
      const message =
        err instanceof VoiceValidationError
          ? `⚠️ ${err.message}`
          : '⚠️ Invalid or unsupported voice message.';
      await this.bridge.replyPrivately(ctx, message);
      return;
    }

    await ctx.telegram.sendChatAction(ctx.chat.id, 'typing').catch(() => {});

    try {
      const fileLink = await ctx.telegram.getFileLink(validated.fileId);
      const audioBuffer = await downloadTelegramAudioBuffer(fileLink.toString());
      const transcription = await this.transcriber.transcribeAudio(audioBuffer, validated.mimeType);

      if (!transcription.isUnderstandable) {
        await this.bridge.replyPrivately(
          ctx,
          '🎙️ Sorry, I could not clearly understand that voice message. Please try recording again in a quieter environment or send your question as text.'
        );
        return;
      }

      const result = await this.agent.ask({
        actor,
        question: transcription.normalizedQuestion,
        detectedLanguage: transcription.detectedLanguage,
      });

      const transcriptHeader = `🎙️ *Heard (${transcription.detectedLanguage}):* _${transcription.transcript.slice(
        0,
        240
      )}_`;
      await this.deliverAnalystResponse(ctx, actor, result, transcriptHeader);
    } catch (err: any) {
      if (err instanceof VoiceValidationError) {
        await this.bridge.replyPrivately(ctx, `⚠️ ${err.message}`);
        return;
      }
      logger.error(`Voice analyst processing failed: ${err?.message || err}`);
      await this.bridge.replyPrivately(
        ctx,
        '⚠️ Sorry, I encountered an error processing your voice query right now. Please try sending your question again or typing it as text.'
      );
    }
  }
}

function splitTelegramText(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let sliceIdx = remaining.lastIndexOf('\n', maxLen);
    if (sliceIdx < maxLen * 0.4) sliceIdx = remaining.lastIndexOf(' ', maxLen);
    if (sliceIdx <= 0) sliceIdx = maxLen;
    parts.push(remaining.slice(0, sliceIdx).trimEnd());
    remaining = remaining.slice(sliceIdx).trimStart();
  }
  if (remaining) parts.push(remaining);
  return parts;
}
