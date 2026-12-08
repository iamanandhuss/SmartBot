import { GoogleGenAI } from '@google/genai';
import { config } from '../../config/env';
import { logger } from '../../config/logger';

export interface VoiceTranscriptionResult {
  transcript: string;
  detectedLanguage: 'ml' | 'en' | 'manglish';
  normalizedQuestion: string;
  confidence: number;
  isUnderstandable: boolean;
}

const TRANSCRIPTION_PROMPT = `You are a speech understanding engine for a Telegram AI Database Analyst bot.
Listen carefully to the attached voice message. The speaker may speak:
1. Natural everyday Kerala Malayalam (including colloquial/regional phrasing and mixed English tech terms like "users", "database", "revenue", "orders", "overtime", "leave", "attendance", "check-in").
2. English (Indian English or general accent).
3. Manglish (Malayalam grammar mixed smoothly with English nouns/verbs).

Tasks:
- Transcribe accurately what the user said ("transcript"). For Malayalam speech, write transcript in Malayalam script (or natural mixed Malayalam + English technical terms). If clearly Manglish/English, keep faithful text.
- Classify "detectedLanguage" as strictly one of: "ml", "en", or "manglish".
- Produce "normalizedQuestion": a clean, unambiguous question capturing the exact intent for the database analyst while keeping all numbers, dates, and entity names exact.
- Set "isUnderstandable": false ONLY if audio is silent, static noise, completely cut off, or impossible to understand.
- Set "confidence": 0.0 to 1.0.

Return ONLY valid JSON without markdown code fences:
{
  "transcript": "...",
  "detectedLanguage": "ml" | "en" | "manglish",
  "normalizedQuestion": "...",
  "confidence": 0.0,
  "isUnderstandable": true
}`;

export class VoiceTranscriptionService {
  private ai: GoogleGenAI | null = null;

  constructor(injectedClient?: GoogleGenAI) {
    if (injectedClient) {
      this.ai = injectedClient;
    } else if (config.gemini.apiKey) {
      this.ai = new GoogleGenAI({
        apiKey: config.gemini.apiKey,
        httpOptions: { apiVersion: 'v1beta' },
      });
    }
  }

  private getModelChain(): string[] {
    return Array.from(
      new Set(
        [
          config.gemini.analystModel,
          'gemini-3.5-flash-lite',
          'gemini-3.5-flash',
          'gemini-3.8-flash',
          'gemini-flash-latest',
        ].filter(Boolean)
      )
    );
  }

  async transcribeAudio(
    audioBuffer: Buffer,
    mimeType: string = 'audio/ogg'
  ): Promise<VoiceTranscriptionResult> {
    if (!this.ai) {
      throw new Error('Gemini API client is not configured');
    }

    const base64Audio = audioBuffer.toString('base64');
    const models = this.getModelChain();
    let lastError: unknown;

    for (const model of models) {
      try {
        const response = await this.ai.models.generateContent({
          model,
          contents: [
            {
              inlineData: {
                data: base64Audio,
                mimeType,
              },
            },
            { text: TRANSCRIPTION_PROMPT },
          ],
          config: {
            temperature: 0,
            responseMimeType: 'application/json',
          },
        });

        const rawText = (response.text || '').trim();
        const jsonText = rawText
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/, '')
          .trim();

        const parsed = JSON.parse(jsonText);
        const transcript = String(parsed.transcript || '').trim();
        const normalizedQuestion = String(parsed.normalizedQuestion || transcript).trim();
        const detectedLanguage =
          parsed.detectedLanguage === 'ml' ||
          parsed.detectedLanguage === 'manglish' ||
          parsed.detectedLanguage === 'en'
            ? parsed.detectedLanguage
            : 'en';
        const confidence =
          typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
            ? Math.max(0, Math.min(1, parsed.confidence))
            : 0.7;
        const isUnderstandable =
          parsed.isUnderstandable !== false && transcript.length > 0 && confidence >= 0.35;

        return {
          transcript,
          detectedLanguage,
          normalizedQuestion: normalizedQuestion || transcript,
          confidence,
          isUnderstandable,
        };
      } catch (err: any) {
        lastError = err;
        logger.warn(`Voice transcription model "${model}" failed (${err?.message || err}); trying fallback.`);
      }
    }

    throw lastError instanceof Error ? lastError : new Error('Failed to transcribe audio');
  }
}
