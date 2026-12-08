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

import {
  convertAudioToTelegramOggOpus,
  detectAudioInputExtension,
  validateVoiceMetadata,
  VoiceValidationError,
} from '../../src/modules/voice/audio-processor';
import { VoiceTranscriptionService } from '../../src/modules/voice/transcription.service';
import { TtsService } from '../../src/modules/voice/tts.service';

function buildTinySilentWavBuffer(durationMs = 150, sampleRate = 24000): Buffer {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe('Voice Audio Processor', () => {
  it('validates voice duration, file size, and allowed MIME types', () => {
    expect(
      validateVoiceMetadata({
        file_id: 'voice-123',
        duration: 8,
        file_size: 24_000,
        mime_type: 'audio/ogg',
      })
    ).toEqual({
      fileId: 'voice-123',
      mimeType: 'audio/ogg',
      duration: 8,
    });

    expect(() => validateVoiceMetadata({ file_id: 'v1', duration: 0 })).toThrow(VoiceValidationError);
    expect(() => validateVoiceMetadata({ file_id: 'v1', duration: 300 })).toThrow(VoiceValidationError);
    expect(() =>
      validateVoiceMetadata({ file_id: 'v1', duration: 10, file_size: 25 * 1024 * 1024 })
    ).toThrow(VoiceValidationError);
    expect(() =>
      validateVoiceMetadata({ file_id: 'v1', duration: 10, mime_type: 'video/mp4' })
    ).toThrow(VoiceValidationError);
  });

  it('detects RIFF WAV vs raw 24kHz PCM audio formats', () => {
    const wav = buildTinySilentWavBuffer();
    expect(detectAudioInputExtension(wav, 'audio/wav')).toEqual({
      ext: 'wav',
      isRawPcm: false,
      pcmRate: 24000,
    });

    const pcm = Buffer.alloc(100);
    expect(detectAudioInputExtension(pcm, 'audio/L16;codec=pcm;rate=24000')).toEqual({
      ext: 'pcm',
      isRawPcm: true,
      pcmRate: 24000,
    });
  });

  it('converts a real WAV buffer into Telegram-compliant OggS/Opus using ffmpeg-static', async () => {
    const wav = buildTinySilentWavBuffer(120, 24000);
    const ogg = await convertAudioToTelegramOggOpus(wav, 'audio/wav');
    expect(ogg.length).toBeGreaterThan(20);
    expect(ogg.subarray(0, 4).toString('ascii')).toBe('OggS');
  });
});

describe('VoiceTranscriptionService (Malayalam, English, Manglish)', () => {
  it('transcribes Malayalam voice audio cleanly', async () => {
    const mockClient = {
      models: {
        generateContent: jest.fn().mockResolvedValue({
          text: JSON.stringify({
            transcript: 'ഇന്ന് എത്ര employees checked in ആയി?',
            detectedLanguage: 'ml',
            normalizedQuestion: 'How many employees checked in today?',
            confidence: 0.94,
            isUnderstandable: true,
          }),
        }),
      },
    } as any;

    const svc = new VoiceTranscriptionService(mockClient);
    const res = await svc.transcribeAudio(Buffer.from('OggS_fake_ml'), 'audio/ogg');

    expect(res.detectedLanguage).toBe('ml');
    expect(res.isUnderstandable).toBe(true);
    expect(res.transcript).toContain('employees');
    expect(res.normalizedQuestion).toContain('checked in');
  });

  it('transcribes Manglish and English voice audio and flags unintelligible noise gracefully', async () => {
    const mockClient = {
      models: {
        generateContent: jest
          .fn()
          .mockResolvedValueOnce({
            text: JSON.stringify({
              transcript: 'Ente database-il innu ethra users register cheythu?',
              detectedLanguage: 'manglish',
              normalizedQuestion: 'How many users registered today?',
              confidence: 0.91,
              isUnderstandable: true,
            }),
          })
          .mockResolvedValueOnce({
            text: JSON.stringify({
              transcript: 'Compare this month working hours with last month',
              detectedLanguage: 'en',
              normalizedQuestion: 'Compare this month working hours with last month',
              confidence: 0.96,
              isUnderstandable: true,
            }),
          })
          .mockResolvedValueOnce({
            text: JSON.stringify({
              transcript: '',
              detectedLanguage: 'ml',
              normalizedQuestion: '',
              confidence: 0.12,
              isUnderstandable: false,
            }),
          }),
      },
    } as any;

    const svc = new VoiceTranscriptionService(mockClient);
    const manglish = await svc.transcribeAudio(Buffer.from('audio1'), 'audio/ogg');
    expect(manglish.detectedLanguage).toBe('manglish');

    const english = await svc.transcribeAudio(Buffer.from('audio2'), 'audio/ogg');
    expect(english.detectedLanguage).toBe('en');

    const noisy = await svc.transcribeAudio(Buffer.from('noise'), 'audio/ogg');
    expect(noisy.isUnderstandable).toBe(false);
  });
});

describe('TtsService (Malayalam & English TTS + Fallback)', () => {
  it('synthesizes Malayalam speech with Gemini TTS and converts output to OGG/Opus', async () => {
    const wavBase64 = buildTinySilentWavBuffer(120, 24000).toString('base64');
    const generateContent = jest.fn().mockResolvedValue({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: 'audio/wav', data: wavBase64 } }],
          },
        },
      ],
    });

    const tts = new TtsService({ models: { generateContent } } as any);
    const out = await tts.synthesize('ഇന്ന് 8 employees check in ചെയ്തിട്ടുണ്ട്.', 'ml-IN');

    expect(out).not.toBeNull();
    expect(out?.mimeType).toBe('audio/ogg');
    expect(out?.audioBuffer.subarray(0, 4).toString('ascii')).toBe('OggS');
    expect(generateContent).toHaveBeenCalledTimes(1);
    const callArg = generateContent.mock.calls[0][0];
    expect(callArg.contents).toContain('Kerala Malayalam');
  });

  it('returns null cleanly when TTS API fails so Telegram falls back to text reply', async () => {
    const generateContent = jest.fn().mockRejectedValue(new Error('TTS quota exceeded'));
    const tts = new TtsService({ models: { generateContent } } as any);

    const out = await tts.synthesize('Hello world', 'en-IN');
    expect(out).toBeNull();
  });
});
