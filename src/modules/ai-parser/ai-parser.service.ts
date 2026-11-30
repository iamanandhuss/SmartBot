import { GoogleGenerativeAI, GenerativeModel } from '@google/generative-ai';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { AttendanceEventType, LeaveType } from '../../types/prisma-shim';

export interface AiParseResult {
  isAttendanceMessage: boolean;
  eventType: AttendanceEventType;
  timeText?: string;         // e.g., "8.36" or "09:45"
  offsetMinutes?: number;    // e.g., -6 from "(−6)"
  leaveType?: LeaveType;
  permissionNote?: string;
  confidence: number;        // 0.0 to 1.0
  reasoning: string;         // AI explanation (never shown to employee)
  rawMessage: string;
}

// ─── Rule-based pre-parser ────────────────────────────────────────────────────
// Handles common attendance message patterns LOCALLY before calling AI.
// This ensures messages are processed even if Gemini API is down.

export function ruleBasedParse(text: string): AiParseResult | null {
  const lower = text.toLowerCase().trim();

  // ── CHECK_IN patterns ───────────────────────────────────────────────────
  // "In 8.36(-6)", "Time in 9.45(-15)", "time in 8 00", "in 09:30", "login 8.30"
  const checkInPatterns = [
    /^(?:time\s+)?in\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^login\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^start\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^(?:good\s+)?morning\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
  ];

  for (const pattern of checkInPatterns) {
    const match = lower.match(pattern);
    if (match) {
      if (Number(match[1]) > 23 || Number(match[2]) > 59) return null;
      const h = match[1].padStart(2, '0');
      const m = match[2];
      const offset = match[3] ? parseInt(match[3], 10) : 0;
      return {
        isAttendanceMessage: true,
        eventType: AttendanceEventType.CHECK_IN,
        timeText: `${h}:${m}`,
        offsetMinutes: offset || undefined,
        confidence: 0.95,
        reasoning: `Rule-based: matched check-in pattern "${match[0]}"`,
        rawMessage: text,
      };
    }
  }

  // ── CHECK_OUT patterns ──────────────────────────────────────────────────
  // "out 9.00", "time out 18:30", "logout 17.00", "done 6.30"
  const checkOutPatterns = [
    /^(?:time\s+)?out\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^logout\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
    /^done\s+(\d{1,2})[.\s:h](\d{2})(?:\s*\(([+-]?\d+)\))?/i,
  ];

  for (const pattern of checkOutPatterns) {
    const match = lower.match(pattern);
    if (match) {
      if (Number(match[1]) > 23 || Number(match[2]) > 59) return null;
      const h = match[1].padStart(2, '0');
      const m = match[2];
      const offset = match[3] ? parseInt(match[3], 10) : 0;
      return {
        isAttendanceMessage: true,
        eventType: AttendanceEventType.CHECK_OUT,
        timeText: `${h}:${m}`,
        offsetMinutes: offset || undefined,
        confidence: 0.95,
        reasoning: `Rule-based: matched check-out pattern "${match[0]}"`,
        rawMessage: text,
      };
    }
  }

  // ── Bare "in" / "out" without time ──────────────────────────────────────
  if (/^(time\s+)?in$/i.test(lower)) {
    return {
      isAttendanceMessage: true,
      eventType: AttendanceEventType.CHECK_IN,
      confidence: 0.85,
      reasoning: 'Rule-based: bare "in" keyword',
      rawMessage: text,
    };
  }
  if (/^(time\s+)?out$/i.test(lower)) {
    return {
      isAttendanceMessage: true,
      eventType: AttendanceEventType.CHECK_OUT,
      confidence: 0.85,
      reasoning: 'Rule-based: bare "out" keyword',
      rawMessage: text,
    };
  }

  // ── LEAVE patterns ─────────────────────────────────────────────────────
  // "today off", "today leave", "off today", "today off as per scrum meeting"
  if (/(?:today\s+(?:off|leave|absent|holiday))|(?:(?:off|leave|absent)\s+today)/i.test(lower)) {
    return {
      isAttendanceMessage: true,
      eventType: AttendanceEventType.LEAVE,
      leaveType: LeaveType.OTHER,
      confidence: 0.90,
      reasoning: 'Rule-based: matched leave/off pattern',
      rawMessage: text,
    };
  }

  // "on leave", "taking leave", "sick leave", "emergency leave"
  if (/(?:on\s+leave|taking\s+leave|sick\s+leave|emergency\s+leave|not\s+coming)/i.test(lower)) {
    let leaveType = LeaveType.OTHER;
    if (/sick/i.test(lower)) leaveType = LeaveType.SICK_LEAVE;
    if (/emergency/i.test(lower)) leaveType = LeaveType.EMERGENCY_LEAVE;
    if (/annual|planned/i.test(lower)) leaveType = LeaveType.ANNUAL_LEAVE;
    return {
      isAttendanceMessage: true,
      eventType: AttendanceEventType.LEAVE,
      leaveType,
      confidence: 0.90,
      reasoning: 'Rule-based: matched leave keyword',
      rawMessage: text,
    };
  }

  // ── PERMISSION patterns ────────────────────────────────────────────────
  // "permission", "early out", "need to leave early", "permission early time out"
  if (/(?:permission|early\s+out|early\s+leave|need\s+(?:to\s+)?leave\s+early|leaving\s+early)/i.test(lower)) {
    return {
      isAttendanceMessage: true,
      eventType: AttendanceEventType.PERMISSION_EARLY_OUT,
      permissionNote: text,
      confidence: 0.85,
      reasoning: 'Rule-based: matched permission/early-out pattern',
      rawMessage: text,
    };
  }

  // "coming late", "will be late", "running late"
  if (/(?:coming\s+late|will\s+be\s+late|running\s+late|reaching\s+late)/i.test(lower)) {
    return {
      isAttendanceMessage: true,
      eventType: AttendanceEventType.PERMISSION_LATE_IN,
      permissionNote: text,
      confidence: 0.85,
      reasoning: 'Rule-based: matched late-in pattern',
      rawMessage: text,
    };
  }

  // No rule matched → return null, let AI handle it
  return null;
}


function isValidClockTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = value.match(/^(\d{1,2}):(\d{2})$/);
  return Boolean(match && Number(match[1]) <= 23 && Number(match[2]) <= 59);
}

// ─── AI-based parser (Gemini) ─────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are an attendance parsing assistant for a company's Telegram attendance group.

Your ONLY job is to parse employee attendance messages into structured JSON.

## Rules
1. NEVER invent attendance times or dates. If the message doesn't contain time, do not set timeText.
2. NEVER assume a message is attendance-related if it is unrelated (e.g., greetings, random chat).
3. Base your eventType classification on actual message content.
4. Report your true confidence (0.0–1.0). Use < 0.75 for ambiguous or unclear messages.
5. The timezone context is Asia/Kolkata (IST, UTC+5:30). Times in messages are local IST times.

## Event Types
- CHECK_IN: Employee reporting arrival/start of work. Keywords: "in", "time in", "login", "start"
- CHECK_OUT: Employee reporting departure/end of work. Keywords: "out", "time out", "logout", "done"
- LEAVE: Full-day leave. Keywords: "off", "leave", "absent", "holiday"
- PERMISSION_EARLY_OUT: Leaving before scheduled end time. Keywords: "permission", "early out", "early leave", "need to leave"
- PERMISSION_LATE_IN: Arriving after scheduled start time. Keywords: "late", "coming late", "will be late"
- PERMISSION_ABSENCE: Temporary absence during work hours.
- UNKNOWN: Cannot determine.

## Time Format Examples
- "8.36(-6)" → timeText: "8:36", offsetMinutes: -6
- "In 9.45(-15)" → eventType: CHECK_IN, timeText: "9:45", offsetMinutes: -15
- "out 9.00" → eventType: CHECK_OUT, timeText: "9:00", offsetMinutes: 0
- "Time in 09:30" → eventType: CHECK_IN, timeText: "09:30"
- "Time in 8 00" → eventType: CHECK_IN, timeText: "8:00"
- "Today off as per the scrum meeting" → eventType: LEAVE, isAttendanceMessage: true, confidence: 0.85

## Leave Types
- ANNUAL_LEAVE: Planned time off
- SICK_LEAVE: Illness-related
- EMERGENCY_LEAVE: Unexpected urgent situation
- OTHER: Mentioned as off/leave without specific type

## Output Format
Return ONLY valid JSON, no markdown, no explanation outside the JSON:
{
  "isAttendanceMessage": boolean,
  "eventType": "CHECK_IN" | "CHECK_OUT" | "LEAVE" | "PERMISSION_EARLY_OUT" | "PERMISSION_LATE_IN" | "PERMISSION_ABSENCE" | "UNKNOWN",
  "timeText": "H:MM" or "HH:MM" or null,
  "offsetMinutes": number or null,
  "leaveType": "ANNUAL_LEAVE" | "SICK_LEAVE" | "EMERGENCY_LEAVE" | "UNPAID_LEAVE" | "COMPENSATORY_LEAVE" | "OTHER" | null,
  "permissionNote": string or null,
  "confidence": 0.0 to 1.0,
  "reasoning": "brief explanation"
}`;

export class AiParserService {
  private model: GenerativeModel | null = null;

  constructor() {
    try {
      const genAI = new GoogleGenerativeAI(config.gemini.apiKey);
      this.model = genAI.getGenerativeModel({ model: config.gemini.model });
    } catch (error) {
      logger.warn('Gemini AI model could not be initialized. Rule-based parser will be used as fallback.', error);
    }
  }

  async parseMessage(messageText: string): Promise<AiParseResult> {
    // ── Step 1: Try rule-based parsing first (fast, no API call) ──────────
    const ruleResult = ruleBasedParse(messageText);
    if (ruleResult) {
      logger.info(`Rule-based attendance parse completed (${ruleResult.eventType}, confidence: ${ruleResult.confidence})`);
      return ruleResult;
    }

    // ── Step 2: Fall back to Gemini AI ────────────────────────────────────
    if (!this.model) {
      logger.debug('No AI model available and no local attendance rule matched');
      return this.uncertainAttendanceResult(messageText, 'No AI model available and no rule matched');
    }

    const prompt = `Parse this attendance message:\n\n"${messageText}"`;
    logger.debug('Sending an unclassified message to the AI attendance parser');

    try {
      const result = await this.model.generateContent([
        { text: SYSTEM_PROMPT },
        { text: prompt },
      ]);

      const rawText = result.response.text().trim();

      // Strip markdown code fences if present
      const jsonText = rawText
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/, '')
        .trim();

      let parsed: any;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        logger.warn('AI returned a non-JSON response');
        return this.uncertainAttendanceResult(messageText, 'AI returned non-JSON response');
      }

      // Validate required fields
      if (typeof parsed.isAttendanceMessage !== 'boolean') {
        return this.uncertainAttendanceResult(messageText, 'Missing isAttendanceMessage field');
      }

      if (!parsed.isAttendanceMessage) {
        return this.nonAttendanceResult(messageText, 'AI classified message as non-attendance');
      }

      const allowedEventTypes = Object.values(AttendanceEventType) as string[];
      const allowedLeaveTypes = Object.values(LeaveType) as string[];
      const eventType = allowedEventTypes.includes(parsed.eventType)
        ? parsed.eventType as AttendanceEventType
        : AttendanceEventType.UNKNOWN;
      const rawConfidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
        ? Math.max(0, Math.min(1, parsed.confidence))
        : 0.4;
      const hasInvalidTime = parsed.timeText != null && !isValidClockTime(parsed.timeText);
      const hasInvalidLeaveType = parsed.leaveType != null && !allowedLeaveTypes.includes(parsed.leaveType);
      const hasInvalidOffset = parsed.offsetMinutes != null &&
        (!Number.isInteger(parsed.offsetMinutes) || Math.abs(parsed.offsetMinutes) > 720);
      const confidence = eventType === AttendanceEventType.UNKNOWN || hasInvalidTime || hasInvalidLeaveType || hasInvalidOffset
        ? Math.min(rawConfidence, 0.4)
        : rawConfidence;

      const parseResult: AiParseResult = {
        isAttendanceMessage: true,
        eventType,
        timeText: isValidClockTime(parsed.timeText) ? parsed.timeText : undefined,
        offsetMinutes: hasInvalidOffset ? undefined : typeof parsed.offsetMinutes === 'number' ? parsed.offsetMinutes : undefined,
        leaveType: allowedLeaveTypes.includes(parsed.leaveType) ? parsed.leaveType as LeaveType : undefined,
        permissionNote: typeof parsed.permissionNote === 'string' ? parsed.permissionNote.slice(0, 500) : undefined,
        confidence,
        reasoning: [typeof parsed.reasoning === 'string' ? parsed.reasoning : '', hasInvalidTime ? 'Invalid time omitted' : '', hasInvalidLeaveType ? 'Invalid leave type omitted' : '']
          .filter(Boolean).join(' ').slice(0, 1000),
        rawMessage: messageText,
      };

      logger.info(`AI attendance parse completed (${parseResult.eventType}, confidence: ${parseResult.confidence})`);
      return parseResult;

    } catch (error) {
      logger.error('AI parsing error:', error);
      return this.uncertainAttendanceResult(messageText, 'AI parsing failed');
    }
  }

  private nonAttendanceResult(messageText: string, reason: string): AiParseResult {
    return {
      isAttendanceMessage: false,
      eventType: AttendanceEventType.UNKNOWN,
      confidence: 0,
      reasoning: `Not attendance: ${reason}`,
      rawMessage: messageText,
    };
  }

  private uncertainAttendanceResult(messageText: string, reason: string): AiParseResult {
    return {
      isAttendanceMessage: true,
      eventType: AttendanceEventType.UNKNOWN,
      confidence: 0,
      reasoning: `Needs admin review: ${reason}`,
      rawMessage: messageText,
    };
  }
}
