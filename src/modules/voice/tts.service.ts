import { GoogleGenAI, Modality } from '@google/genai';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { convertAudioToTelegramOggOpus } from './audio-processor';

export interface TtsGenerationResult {
  audioBuffer: Buffer;
  mimeType: 'audio/ogg';
  provider: string;
  model: string;
}

export class TtsService {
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

  private getGeminiTtsModelChain(): string[] {
    return Array.from(
      new Set(
        [
          config.gemini.ttsModel,
          'gemini-3.8-flash-tts',
          'gemini-3.8-flash-lite-tts',
          'gemini-2.5-flash-preview-tts',
        ].filter(Boolean)
      )
    );
  }

  private buildSpeechPrompt(text: string, language: 'ml-IN' | 'en-IN'): string {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (language === 'ml-IN') {
      return (
        'Speak naturally in a warm, friendly, conversational everyday Kerala Malayalam tone ' +
        '(avoid overly stiff bookish tone; pronounce English technical terms clearly and naturally within the sentence): ' +
        clean
      );
    }
    return `Speak clearly in a warm, friendly, conversational tone: ${clean}`;
  }

  private async synthesizeWithGemini(
    spokenText: string,
    language: 'ml-IN' | 'en-IN'
  ): Promise<TtsGenerationResult> {
    if (!this.ai) {
      throw new Error('Gemini API client is not configured');
    }

    const voiceName = language === 'ml-IN' ? 'Aoede' : 'Kore';
    const models = this.getGeminiTtsModelChain();
    let lastErr: unknown;

    for (const model of models) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await this.ai.models.generateContent({
            model,
            contents: this.buildSpeechPrompt(spokenText, language),
            config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName,
                  },
                },
              },
            },
          });

          const parts = response.candidates?.[0]?.content?.parts ?? [];
          const audioPart = parts.find((p: any) => p?.inlineData?.data);
          if (!audioPart?.inlineData?.data) {
            throw new Error(`Model ${model} returned no inline audio data`);
          }

          const rawAudio = Buffer.from(audioPart.inlineData.data, 'base64');
          const mimeType = audioPart.inlineData.mimeType || 'audio/wav';
          const oggBuffer = await convertAudioToTelegramOggOpus(rawAudio, mimeType);

          return {
            audioBuffer: oggBuffer,
            mimeType: 'audio/ogg',
            provider: 'gemini',
            model,
          };
        } catch (err: any) {
          lastErr = err;
          const isTransientNetwork = /fetch failed|timeout|ECONNRESET|ETIMEDOUT/i.test(
            String(err?.message || err)
          );
          if (attempt === 0 && isTransientNetwork) {
            logger.warn(`Gemini TTS "${model}" transient error (${err?.message || err}); retrying once.`);
            continue;
          }
          logger.warn(`Gemini TTS model "${model}" failed (${err?.message || err}); trying fallback.`);
          break;
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error('All Gemini TTS models failed');
  }

  private async synthesizeWithGoogleCloud(
    spokenText: string,
    language: 'ml-IN' | 'en-IN'
  ): Promise<TtsGenerationResult> {
    const apiKey = config.voice.googleCloudTtsKey;
    if (!apiKey) {
      throw new Error('GOOGLE_CLOUD_TTS_KEY is not configured');
    }

    const response = await fetch(
      `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: { text: spokenText },
          voice: {
            languageCode: language,
            name: language === 'ml-IN' ? 'ml-IN-Wavenet-A' : 'en-IN-Wavenet-A',
          },
          audioConfig: {
            audioEncoding: 'OGG_OPUS',
          },
        }),
      }
    );

    if (!response.ok) {
      throw new Error(`Google Cloud TTS returned HTTP ${response.status}`);
    }

    const data: any = await response.json();
    if (!data?.audioContent) {
      throw new Error('Google Cloud TTS returned empty audioContent');
    }

    return {
      audioBuffer: Buffer.from(data.audioContent, 'base64'),
      mimeType: 'audio/ogg',
      provider: 'google-cloud',
      model: language === 'ml-IN' ? 'ml-IN-Wavenet-A' : 'en-IN-Wavenet-A',
    };
  }

  /**
   * Generate OGG/Opus speech audio. Returns null on TTS error so caller falls back gracefully to text.
   */
  async synthesize(
    spokenText: string,
    language: 'ml-IN' | 'en-IN'
  ): Promise<TtsGenerationResult | null> {
    if (!spokenText || !spokenText.trim()) return null;
    if (config.voice.ttsProvider === 'none') return null;

    const cleanSpeech = spokenText.trim().slice(0, 1200);

    try {
      if (config.voice.ttsProvider === 'google-cloud') {
        try {
          return await this.synthesizeWithGoogleCloud(cleanSpeech, language);
        } catch (err: any) {
          logger.warn(`Google Cloud TTS failed (${err?.message}); falling back to Gemini TTS.`);
          return await this.synthesizeWithGemini(cleanSpeech, language);
        }
      }

      return await this.synthesizeWithGemini(cleanSpeech, language);
    } catch (err: any) {
      logger.warn(`TTS generation failed gracefully (falling back to text reply): ${err?.message || err}`);
      return null;
    }
  }
}
