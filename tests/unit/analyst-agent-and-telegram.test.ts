jest.mock('../../src/config/env', () => ({
  config: {
    gemini: { apiKey: 'test-key', model: 'gemini-2.5-flash', analystModel: 'gemini-2.5-flash', ttsModel: 'gemini-3.8-flash-tts' },
    voice: {
      ttsProvider: 'gemini',
      defaultLanguage: 'ml-IN',
      defaultReplyMode: 'both',
      maxDurationSec: 120,
      maxBytes: 10 * 1024 * 1024,
    },
    analyst: { queryTimeoutMs: 5000, maxRows: 100, rateLimitPerMinute: 15 },
  },
}));

jest.mock('../../src/config/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockQuery = jest.fn();
const mockRelease = jest.fn();

jest.mock('../../src/config/readonly-database', () => {
  const actual = jest.requireActual('../../src/config/readonly-database');
  return {
    ...actual,
    executeReadOnlyQuery: jest.fn(),
    checkReadOnlyHealth: jest.fn().mockResolvedValue({ ok: true, latencyMs: 12 }),
  };
});

import { executeReadOnlyQuery, ReadOnlyDatabaseError } from '../../src/config/readonly-database';
import { executeAnalystTool } from '../../src/modules/ai-analyst/analytics-tools';
import { AnalystActor } from '../../src/modules/ai-analyst/analyst-schema';
import { conversationStore } from '../../src/modules/ai-analyst/conversation-store';
import { GeminiDatabaseAgent } from '../../src/modules/ai-analyst/gemini-agent';
import { TelegramAnalystHandler } from '../../src/modules/ai-analyst/analyst-telegram.handler';
import { UserRole } from '../../src/types/prisma-shim';

const mockExecReadOnly = executeReadOnlyQuery as jest.Mock;

const adminActor: AnalystActor = {
  telegramId: '7990298975',
  employeeId: 'emp-admin',
  employeeName: 'Admin User',
  employeeCode: 'ADM1',
  role: UserRole.ADMIN,
};

const viewerActor: AnalystActor = {
  telegramId: '888000111',
  employeeId: 'emp-v1',
  employeeName: 'Aswathy',
  employeeCode: 'BK',
  role: UserRole.VIEWER,
};

describe('Analytics Tools, Security Boundaries, and DB Timeout Handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    conversationStore.clearAllForTesting();
  });

  it('executes get_registration_stats for ADMIN using read-only Postgres pool', async () => {
    mockExecReadOnly
      .mockResolvedValueOnce({
        rows: [{ portal_users_registered: 2, total_active_portal_users: 9, employees_joined: 1, total_active_employees: 8 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [{ portal_users_registered: 1, employees_joined: 0 }],
        rowCount: 1,
      });

    const out = await executeAnalystTool('get_registration_stats', { period: 'today' }, adminActor);
    expect(out.period).toBe('today');
    expect((out.current as any).portal_users_registered).toBe(2);
    expect((out.current as any).total_active_employees).toBe(8);
  });

  it('prevents VIEWER from seeing org-wide user registrations and scopes to SELF_ONLY', async () => {
    mockExecReadOnly.mockResolvedValueOnce({
      rows: [{ name: 'Aswathy', employee_code: 'BK', joined_at: '2026-11-01T00:00:00Z' }],
      rowCount: 1,
    });

    const out = await executeAnalystTool('get_registration_stats', { period: 'today' }, viewerActor);
    expect(out.scope).toBe('SELF_ONLY');
    expect(mockExecReadOnly.mock.calls[0][1]).toEqual(['emp-v1']);
  });

  it('rejects UPDATE/DELETE inside execute_readonly_analysis without touching DB', async () => {
    const deleteOut = await executeAnalystTool(
      'execute_readonly_analysis',
      { sql: 'DELETE FROM attendance_records' },
      adminActor
    );
    expect(deleteOut.error).toContain('Only single SELECT queries are permitted');

    const updateOut = await executeAnalystTool(
      'execute_readonly_analysis',
      { sql: "SELECT * FROM employees WHERE name = 'x'; UPDATE employees SET is_active = false" },
      adminActor
    );
    expect(updateOut.error).toContain('Multiple SQL statements');
    expect(mockExecReadOnly).not.toHaveBeenCalled();
  });

  it('handles database statement timeout errors gracefully without leaking internals', async () => {
    mockExecReadOnly.mockRejectedValueOnce(
      new ReadOnlyDatabaseError('Database query timed out', 'TIMEOUT')
    );

    const out = await executeAnalystTool(
      'execute_readonly_analysis',
      { sql: 'SELECT COUNT(*) FROM attendance_records' },
      adminActor
    );
    expect(out.errorCode).toBe('TIMEOUT');
    expect(out.error).toBe('Database query timed out');
  });

  it('allows VIEWER to check team presence, leave status, and presence at a particular time WITHOUT exposing colleagues overtime or worked hours', async () => {
    mockExecReadOnly
      .mockResolvedValueOnce({
        rows: [
          {
            employee_id: 'emp-v1',
            name: 'Aswathy',
            employee_code: 'BK',
            department: 'Ops',
            record_status: 'PRESENT',
            first_check_in: '2026-12-08T09:00:00.000Z',
            last_check_out: '2026-12-08T18:30:00.000Z',
            is_workday: true,
          },
          {
            employee_id: 'emp-2',
            name: 'Prakash',
            employee_code: 'VV',
            department: 'Ops',
            record_status: 'PRESENT',
            first_check_in: '2026-12-08T08:45:00.000Z',
            last_check_out: '2026-12-08T13:00:00.000Z',
            is_workday: true,
          },
          {
            employee_id: 'emp-3',
            name: 'Sajna',
            employee_code: 'SJS',
            department: 'Tech',
            record_status: 'LEAVE',
            first_check_in: null,
            last_check_out: null,
            is_workday: true,
          },
        ],
        rowCount: 3,
      })
      .mockResolvedValueOnce({
        rows: [
          {
            employee_id: 'emp-3',
            type: 'ANNUAL_LEAVE',
            status: 'APPROVED',
            is_full_day: true,
            is_preallocated: true,
            start_time: null,
            end_time: null,
          },
        ],
        rowCount: 1,
      });

    const out = await executeAnalystTool(
      'get_team_presence_and_leaves',
      { date: '2026-12-08', time: '14:30' },
      viewerActor
    );

    expect(out.scope).toBe('TEAM_PRESENCE_AND_LEAVES');
    expect((out.summary as any).allUsersPresent).toBe(false);
    expect((out.summary as any).presentCount).toBe(2);
    expect((out.summary as any).onLeaveCount).toBe(1);
    expect((out.summary as any).presentAtTimeCount).toBe(1); // Aswathy yes, Prakash checked out at 13:00, Sajna on leave
    expect((out.summary as any).notPresentAtTimeCount).toBe(2);

    const employees = out.employees as any[];
    const prakash = employees.find((e) => e.employeeCode === 'VV');
    expect(prakash.isPresentAtRequestedTime).toBe(false);
    expect(prakash.timePresenceReason).toContain('Checked out before 14:30');
    // Colleagues' worked hours, overtime, late minutes, and exact punch timestamps must NEVER appear
    expect(prakash.workingMinutes).toBeUndefined();
    expect(prakash.overtimeMinutes).toBeUndefined();
    expect(prakash.firstCheckIn).toBeUndefined();
    expect(prakash.lastCheckOut).toBeUndefined();

    const aswathy = employees.find((e) => e.employeeCode === 'BK');
    expect(aswathy.isPresentAtRequestedTime).toBe(true);
  });

  it('allows VIEWER leave enquiry across team while masking colleagues private descriptions', async () => {
    mockExecReadOnly
      .mockResolvedValueOnce({
        rows: [{ type: 'ANNUAL_LEAVE', status: 'APPROVED', is_preallocated: true, count: 2 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [
          { name: 'Aswathy', employee_code: 'BK', date: '2026-12-10T00:00:00.000Z', type: 'ANNUAL_LEAVE', status: 'APPROVED', description: 'Personal family trip' },
          { name: 'Prakash', employee_code: 'VV', date: '2026-12-11T00:00:00.000Z', type: 'SICK_LEAVE', status: 'APPROVED', description: null },
        ],
        rowCount: 2,
      });

    const out = await executeAnalystTool('get_leave_analytics', { period: 'this_month' }, viewerActor);
    expect(out.scope).toBe('TEAM_LEAVE_ENQUIRY');
    expect((out.leaveEntries as any[])).toHaveLength(2);
    // Verify SQL query masked colleague descriptions with $3 = actor.employeeId
    expect(mockExecReadOnly.mock.calls[1][0]).toContain('CASE WHEN lp.employee_id = $3 THEN lp.description ELSE NULL END');
    expect(mockExecReadOnly.mock.calls[1][1][2]).toBe('emp-v1');
  });
});

describe('GeminiDatabaseAgent Function Calling & Isolated Session Memory', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    conversationStore.clearAllForTesting();
  });

  it('selects database tools via function calling, answers in conversational Malayalam, and supports follow-ups', async () => {
    mockExecReadOnly
      .mockResolvedValueOnce({
        rows: [{ portal_users_registered: 3, total_active_portal_users: 9, employees_joined: 1, total_active_employees: 8 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [{ portal_users_registered: 1, employees_joined: 0 }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({
        rows: [{
          total_records: 8,
          present_days: 6,
          absent_days: 1,
          leave_days: 1,
          late_count: 2,
          total_late_minutes: 25,
        }],
        rowCount: 1,
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const generateContent = jest
      .fn()
      // Turn 1 step 1: tool call
      .mockResolvedValueOnce({
        functionCalls: [{ name: 'get_registration_stats', args: { period: 'today' } }],
        candidates: [{ content: { parts: [{ functionCall: { name: 'get_registration_stats', args: { period: 'today' } } }] } }],
      })
      // Turn 1 step 2: final Malayalam response
      .mockResolvedValueOnce({
        text: '<TEXT>ഇന്ന് നിങ്ങളുടെ ഡാറ്റാബേസിൽ *3* പുതിയ users രജിസ്റ്റർ ചെയ്തിട്ടുണ്ട്.</TEXT><SPEECH>ഇന്ന് നിങ്ങളുടെ ഡാറ്റാബേസിൽ 3 പുതിയ users രജിസ്റ്റർ ചെയ്തിട്ടുണ്ട്.</SPEECH>',
      })
      // Turn 2 follow-up step 1: tool call
      .mockResolvedValueOnce({
        functionCalls: [{ name: 'get_attendance_summary', args: { period: 'today' } }],
        candidates: [{ content: { parts: [{ functionCall: { name: 'get_attendance_summary', args: { period: 'today' } } }] } }],
      })
      // Turn 2 step 2: follow-up answer referencing Turn 1 context
      .mockResolvedValueOnce({
        text: '<TEXT>ഇന്ന് 8 പേരിൽ 6 പേർ present ആണ്, 2 പേർ late ആയിരുന്നു.</TEXT><SPEECH>ഇന്ന് 8 പേരിൽ 6 പേർ present ആണ്, 2 പേർ late ആയിരുന്നു.</SPEECH>',
      });

    const agent = new GeminiDatabaseAgent({ models: { generateContent } } as any);

    const first = await agent.ask({
      actor: adminActor,
      question: 'Ente database-il innu ethra users register cheythu?',
      detectedLanguage: 'manglish',
    });

    expect(first.toolsCalled).toEqual(['get_registration_stats']);
    expect(first.responseLanguage).toBe('ml-IN');
    expect(first.replyText).toContain('3');
    expect(first.spokenText).not.toContain('*');

    const followUp = await agent.ask({
      actor: adminActor,
      question: 'How many were late today?',
    });

    expect(followUp.toolsCalled).toEqual(['get_attendance_summary']);
    // Second call received Turn 1 user/model history in `contents`
    const thirdApiCallContents = generateContent.mock.calls[2][0].contents;
    expect(thirdApiCallContents.length).toBeGreaterThanOrEqual(3);
    // Conversation memory must remain isolated from another user
    expect(conversationStore.getHistory(viewerActor.telegramId)).toHaveLength(0);
  });
});

describe('TelegramAnalystHandler End-to-End (Voice, Text, Unauthorized, TTS & Gemini Failures)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    conversationStore.clearAllForTesting();
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => Uint8Array.from([79, 103, 103, 83, 1, 2, 3, 4]).buffer,
    });
  });

  function createBridge(actor: AnalystActor | null) {
    const replyPrivately = jest.fn().mockResolvedValue(undefined);
    const replyUnlinked = jest.fn().mockResolvedValue(undefined);
    const reply = jest.fn().mockResolvedValue(undefined);
    const replyWithVoice = jest.fn().mockResolvedValue(undefined);
    const sendVoice = jest.fn().mockResolvedValue(undefined);
    const sendMessage = jest.fn().mockResolvedValue(undefined);
    const sendChatAction = jest.fn().mockResolvedValue(undefined);
    const getFileLink = jest.fn().mockResolvedValue(new URL('https://api.telegram.org/file/botTOKEN/voice/v1.oga'));

    const bot = { telegram: { sendVoice, sendMessage } } as any;
    const ctx = {
      chat: { id: 7990298975, type: 'private' },
      from: { id: 7990298975, username: 'anand' },
      reply,
      replyWithVoice,
      telegram: { sendChatAction, getFileLink },
      message: {
        text: 'How many users registered today?',
        voice: { file_id: 'f1', duration: 4, file_size: 8000, mime_type: 'audio/ogg' },
      },
    } as any;

    return {
      ctx,
      replyPrivately,
      replyUnlinked,
      reply,
      replyWithVoice,
      bridge: {
        bot,
        resolveActor: jest.fn().mockResolvedValue(actor),
        replyUnlinked,
        replyPrivately,
      },
    };
  }

  it('blocks unauthorized Telegram user on both text and voice', async () => {
    const { ctx, bridge, replyUnlinked } = createBridge(null);
    const handler = new TelegramAnalystHandler(bridge, {
      agent: { ask: jest.fn() } as any,
      transcriber: { transcribeAudio: jest.fn() } as any,
      tts: { synthesize: jest.fn() } as any,
    });

    await handler.handleTextQuestion(ctx, 'Show database summary');
    await handler.handleVoiceMessage(ctx);

    expect(replyUnlinked).toHaveBeenCalledTimes(2);
  });

  it('handles Telegram Malayalam voice -> transcription -> agent -> voice + text reply', async () => {
    const { ctx, bridge, reply, replyWithVoice } = createBridge(adminActor);
    const fakeOgg = Buffer.from('OggS_reply');

    const handler = new TelegramAnalystHandler(bridge, {
      transcriber: {
        transcribeAudio: jest.fn().mockResolvedValue({
          transcript: 'ഇന്ന് എത്ര പേർ check in ചെയ്തു?',
          detectedLanguage: 'ml',
          normalizedQuestion: 'How many employees checked in today?',
          confidence: 0.93,
          isUnderstandable: true,
        }),
      } as any,
      agent: {
        ask: jest.fn().mockResolvedValue({
          replyText: 'ഇന്ന് 6 ജീവനക്കാർ check in ചെയ്തിട്ടുണ്ട്.',
          spokenText: 'ഇന്ന് 6 ജീവനക്കാർ check in ചെയ്തിട്ടുണ്ട്.',
          responseLanguage: 'ml-IN',
          toolsCalled: ['get_attendance_summary'],
          modelUsed: 'gemini-2.5-flash',
        }),
      } as any,
      tts: {
        synthesize: jest.fn().mockResolvedValue({
          audioBuffer: fakeOgg,
          mimeType: 'audio/ogg',
          provider: 'gemini',
          model: 'gemini-3.8-flash-tts',
        }),
      } as any,
    });

    await handler.handleVoiceMessage(ctx);

    expect(replyWithVoice).toHaveBeenCalledWith({
      source: fakeOgg,
      filename: 'analyst_reply.ogg',
    });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0][0]).toContain('ഇന്ന് 6 ജീവനക്കാർ check in ചെയ്തിട്ടുണ്ട്.');
  });

  it('falls back gracefully to text when TTS fails even in voice-only mode', async () => {
    const { ctx, bridge, reply, replyWithVoice } = createBridge(adminActor);
    conversationStore.setReplyMode(adminActor.telegramId, 'voice');

    const handler = new TelegramAnalystHandler(bridge, {
      agent: {
        ask: jest.fn().mockResolvedValue({
          replyText: 'Today 6 out of 8 active employees are present.',
          spokenText: 'Today 6 out of 8 active employees are present.',
          responseLanguage: 'en-IN',
          toolsCalled: ['get_attendance_summary'],
          modelUsed: 'gemini-2.5-flash',
        }),
      } as any,
      tts: {
        synthesize: jest.fn().mockResolvedValue(null),
      } as any,
    });

    await handler.handleTextQuestion(ctx, 'How many present today?');

    expect(replyWithVoice).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0][0]).toContain('Today 6 out of 8 active employees are present.');
  });

  it('handles Gemini API failures cleanly without exposing keys or SQL stack traces', async () => {
    const { ctx, bridge, replyPrivately } = createBridge(adminActor);
    const handler = new TelegramAnalystHandler(bridge, {
      agent: {
        ask: jest.fn().mockRejectedValue(new Error('429 Quota exceeded key=AIzaSecret')),
      } as any,
      tts: { synthesize: jest.fn() } as any,
    });

    await handler.handleTextQuestion(ctx, 'Give me total overtime');

    expect(replyPrivately).toHaveBeenCalledTimes(1);
    const msg = replyPrivately.mock.calls[0][1];
    expect(msg).not.toContain('AIzaSecret');
    expect(msg).not.toContain('SELECT');
  });

  it('supports /language, /voice, /text, /reset, /aistatus commands and rate-limit protection', async () => {
    const { ctx, bridge, replyPrivately } = createBridge(adminActor);
    const handler = new TelegramAnalystHandler(bridge, {
      agent: { ask: jest.fn() } as any,
      tts: { synthesize: jest.fn() } as any,
    });

    await handler.handleLanguage(ctx, 'en');
    expect(conversationStore.getOrCreateSession(adminActor.telegramId).languagePreference).toBe('en-IN');

    await handler.handleVoiceMode(ctx, 'voice');
    expect(conversationStore.getOrCreateSession(adminActor.telegramId).replyMode).toBe('voice');

    await handler.handleVoiceMode(ctx, 'text');
    expect(conversationStore.getOrCreateSession(adminActor.telegramId).replyMode).toBe('text');

    conversationStore.appendTurn(adminActor.telegramId, { role: 'user', text: 'q1' });
    expect(conversationStore.getHistory(adminActor.telegramId)).toHaveLength(1);
    await handler.handleReset(ctx);
    expect(conversationStore.getHistory(adminActor.telegramId)).toHaveLength(0);

    await handler.handleAiStatus(ctx);
    expect(replyPrivately.mock.calls.some((c) => String(c[1]).includes('Read-Only DB'))).toBe(true);

    for (let i = 0; i < 15; i++) {
      expect(conversationStore.checkAndConsumeRateLimit(adminActor.telegramId).allowed).toBe(true);
    }
    const blocked = conversationStore.checkAndConsumeRateLimit(adminActor.telegramId);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);
  });
});
