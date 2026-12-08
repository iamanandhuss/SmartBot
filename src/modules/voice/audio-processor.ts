import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import ffmpegPath from 'ffmpeg-static';
import { config } from '../../config/env';

const execFileAsync = promisify(execFile);

export class VoiceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoiceValidationError';
  }
}

export interface TelegramVoiceMeta {
  file_id?: string;
  duration?: number;
  file_size?: number;
  mime_type?: string;
}

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/ogg',
  'audio/opus',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
]);

export function validateVoiceMetadata(voice?: TelegramVoiceMeta | null): {
  fileId: string;
  mimeType: string;
  duration: number;
} {
  if (!voice?.file_id) {
    throw new VoiceValidationError('Invalid voice message: missing Telegram file reference.');
  }

  const duration = typeof voice.duration === 'number' ? voice.duration : 0;
  if (duration <= 0) {
    throw new VoiceValidationError('Voice message has no audible duration.');
  }
  if (duration > config.voice.maxDurationSec) {
    throw new VoiceValidationError(
      `Voice message is too long (${duration}s). Maximum allowed duration is ${config.voice.maxDurationSec}s.`
    );
  }

  if (typeof voice.file_size === 'number' && voice.file_size > config.voice.maxBytes) {
    const maxMb = Math.round(config.voice.maxBytes / (1024 * 1024));
    throw new VoiceValidationError(
      `Voice file exceeds the ${maxMb}MB size limit. Please send a shorter voice message.`
    );
  }

  const rawMime = (voice.mime_type || 'audio/ogg').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_AUDIO_MIME_TYPES.has(rawMime)) {
    throw new VoiceValidationError(
      `Unsupported audio format (${rawMime}). Please send a standard Telegram voice note.`
    );
  }

  return {
    fileId: voice.file_id,
    mimeType: rawMime,
    duration,
  };
}

export async function downloadTelegramAudioBuffer(
  fileUrl: string,
  maxBytes: number = config.voice.maxBytes
): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  try {
    const response = await fetch(fileUrl, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Telegram file download failed with status ${response.status}`);
    }

    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length === 0) {
      throw new VoiceValidationError('Downloaded voice message was empty.');
    }
    if (buffer.length > maxBytes) {
      throw new VoiceValidationError('Voice file exceeds the maximum allowed byte size.');
    }
    return buffer;
  } finally {
    clearTimeout(timer);
  }
}

export function detectAudioInputExtension(buffer: Buffer, mimeType?: string): {
  ext: string;
  isRawPcm: boolean;
  pcmRate: number;
} {
  const mime = (mimeType || '').toLowerCase();
  const isRiffWav =
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE';

  if (isRiffWav || mime.includes('wav')) {
    return { ext: 'wav', isRawPcm: false, pcmRate: 24000 };
  }
  if (mime.includes('ogg') || mime.includes('opus')) {
    return { ext: 'ogg', isRawPcm: false, pcmRate: 24000 };
  }
  if (mime.includes('mpeg') || mime.includes('mp3')) {
    return { ext: 'mp3', isRawPcm: false, pcmRate: 24000 };
  }

  const rateMatch = mime.match(/rate=(\d+)/);
  const pcmRate = rateMatch ? Number(rateMatch[1]) : 24000;
  return { ext: 'pcm', isRawPcm: true, pcmRate };
}

export type FfmpegRunner = (binary: string, args: string[]) => Promise<void>;

async function defaultFfmpegRunner(binary: string, args: string[]): Promise<void> {
  await execFileAsync(binary, args, { timeout: 20_000 });
}

export async function convertAudioToTelegramOggOpus(
  audioBuffer: Buffer,
  mimeType?: string,
  runner: FfmpegRunner = defaultFfmpegRunner
): Promise<Buffer> {
  if (!ffmpegPath) {
    throw new Error('ffmpeg-static binary is unavailable on this platform');
  }
  if (!audioBuffer || audioBuffer.length === 0) {
    throw new Error('Cannot convert empty audio buffer');
  }

  const mime = (mimeType || '').toLowerCase();
  const isAlreadyOgg =
    (bufferStartsWithOgg(audioBuffer) && (mime.includes('ogg') || mime.includes('opus')));
  if (isAlreadyOgg) {
    return audioBuffer;
  }

  const token = crypto.randomUUID();
  const { ext, isRawPcm, pcmRate } = detectAudioInputExtension(audioBuffer, mimeType);
  const inputPath = path.join(os.tmpdir(), `tg_tts_in_${token}.${ext}`);
  const outputPath = path.join(os.tmpdir(), `tg_tts_out_${token}.ogg`);

  const args: string[] = ['-y', '-loglevel', 'error'];
  if (isRawPcm) {
    args.push('-f', 's16le', '-ar', String(pcmRate), '-ac', '1');
  }
  args.push(
    '-i',
    inputPath,
    '-c:a',
    'libopus',
    '-b:a',
    '32k',
    '-vbr',
    'on',
    '-compression_level',
    '10',
    '-application',
    'voip',
    '-ac',
    '1',
    '-f',
    'ogg',
    outputPath
  );

  try {
    await fs.writeFile(inputPath, audioBuffer);
    await runner(ffmpegPath, args);
    const converted = await fs.readFile(outputPath);
    if (converted.length === 0) {
      throw new Error('Converted OGG/Opus audio file is empty');
    }
    return converted;
  } finally {
    await Promise.all([
      fs.unlink(inputPath).catch(() => {}),
      fs.unlink(outputPath).catch(() => {}),
    ]);
  }
}

function bufferStartsWithOgg(buf: Buffer): boolean {
  return buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS';
}
