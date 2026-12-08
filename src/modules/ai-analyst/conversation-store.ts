import { config } from '../../config/env';

export type SupportedLanguagePreference = 'ml-IN' | 'en-IN' | 'auto';
export type VoiceReplyMode = 'both' | 'voice' | 'text';

export interface ConversationTurn {
  role: 'user' | 'assistant';
  text: string;
  detectedLanguage?: 'ml' | 'en' | 'manglish';
  timestamp: number;
}

export interface UserSessionState {
  telegramId: string;
  languagePreference: SupportedLanguagePreference;
  replyMode: VoiceReplyMode;
  turns: ConversationTurn[];
  lastAccessedAt: number;
}

const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes inactivity expiry
const MAX_TURNS = 12; // Up to 6 user/assistant exchanges per isolated user

export class ConversationStore {
  private sessions = new Map<string, UserSessionState>();
  private rateBuckets = new Map<string, number[]>();

  private pruneIfExpired(telegramId: string, now: number = Date.now()): UserSessionState | null {
    const existing = this.sessions.get(telegramId);
    if (!existing) return null;
    if (now - existing.lastAccessedAt > SESSION_TTL_MS) {
      // Clear expired conversation turns while keeping explicit replyMode/language defaults fresh
      this.sessions.delete(telegramId);
      return null;
    }
    return existing;
  }

  getOrCreateSession(telegramId: string, now: number = Date.now()): UserSessionState {
    const valid = this.pruneIfExpired(telegramId, now);
    if (valid) {
      valid.lastAccessedAt = now;
      return valid;
    }

    const defaultLang: SupportedLanguagePreference =
      config.voice.defaultLanguage.toLowerCase().startsWith('en') ? 'en-IN' : 'ml-IN';

    const fresh: UserSessionState = {
      telegramId,
      languagePreference: defaultLang,
      replyMode: config.voice.defaultReplyMode,
      turns: [],
      lastAccessedAt: now,
    };
    this.sessions.set(telegramId, fresh);
    return fresh;
  }

  appendTurn(telegramId: string, turn: Omit<ConversationTurn, 'timestamp'>, now: number = Date.now()): void {
    const session = this.getOrCreateSession(telegramId, now);
    const trimmedText = turn.text.trim().slice(0, 2000);
    if (!trimmedText) return;

    session.turns.push({
      ...turn,
      text: trimmedText,
      timestamp: now,
    });

    if (session.turns.length > MAX_TURNS) {
      session.turns = session.turns.slice(session.turns.length - MAX_TURNS);
    }
    session.lastAccessedAt = now;
  }

  getHistory(telegramId: string, now: number = Date.now()): ConversationTurn[] {
    const session = this.pruneIfExpired(telegramId, now);
    if (!session) return [];
    session.lastAccessedAt = now;
    return [...session.turns];
  }

  setLanguagePreference(telegramId: string, lang: SupportedLanguagePreference): UserSessionState {
    const session = this.getOrCreateSession(telegramId);
    session.languagePreference = lang;
    return session;
  }

  setReplyMode(telegramId: string, mode: VoiceReplyMode): UserSessionState {
    const session = this.getOrCreateSession(telegramId);
    session.replyMode = mode;
    return session;
  }

  resetConversation(telegramId: string): void {
    const existing = this.sessions.get(telegramId);
    if (existing) {
      existing.turns = [];
      existing.lastAccessedAt = Date.now();
    }
  }

  clearAllForTesting(): void {
    this.sessions.clear();
    this.rateBuckets.clear();
  }

  /**
   * Sliding 60-second per-user rate limit guard to prevent Gemini & DB abuse.
   */
  checkAndConsumeRateLimit(telegramId: string, now: number = Date.now()): {
    allowed: boolean;
    retryAfterSec?: number;
  } {
    const limit = config.analyst.rateLimitPerMinute;
    const windowStart = now - 60_000;
    const timestamps = (this.rateBuckets.get(telegramId) ?? []).filter((ts) => ts > windowStart);

    if (timestamps.length >= limit) {
      const oldest = timestamps[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
      this.rateBuckets.set(telegramId, timestamps);
      return { allowed: false, retryAfterSec };
    }

    timestamps.push(now);
    this.rateBuckets.set(telegramId, timestamps);
    return { allowed: true };
  }
}

export const conversationStore = new ConversationStore();
