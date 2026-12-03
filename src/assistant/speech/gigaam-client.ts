import {AudioError} from './errors.js';
import type {Transcribe} from './transcribe.js';

/**
 * Движок распознавания речи: `whisper` (по умолчанию, локальный воркер) или
 * `gigaam` (Python-сервис `gigaam-service/`, `ASR_ENGINE=gigaam`).
 */
export const asrEngine: 'whisper' | 'gigaam' =
  process.env.ASR_ENGINE === 'gigaam' ? 'gigaam' : 'whisper';

const base = (() => {
  if (asrEngine !== 'gigaam') {
    return undefined;
  }
  try {
    const address = new URL(process.env.GIGAAM_URL ?? 'http://gigaam:8083');
    if (address.protocol === 'http:' || address.protocol === 'https:') {
      return address;
    }
  } catch {
    /* Неверный адрес обрабатывается ниже. */
  }
  console.warn('Invalid GIGAAM_URL');
  return undefined;
})();

/** Срок ответа сервиса GigaAM в миллисекундах (`GIGAAM_TIMEOUT_MS`). */
const TIMEOUT_MS = (() => {
  const value = Number(process.env.GIGAAM_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 20_000;
})();

function toPcm16(samples: Float32Array) {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]!));
    pcm.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return pcm;
}

/** Распознаёт 16-кГц сэмплы через сервис GigaAM. */
export const transcribeGigaam: Transcribe = async (
  samples,
  signal,
  timeoutMs = TIMEOUT_MS,
) => {
  if (!base) {
    throw new AudioError('transcription_failed', 'Сервис GigaAM не настроен');
  }
  try {
    const response = await fetch(new URL('/recognize', base), {
      method: 'POST',
      headers: {'Content-Type': 'application/octet-stream'},
      body: toPcm16(samples),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) {
      throw new Error(`GigaAM status ${response.status}`);
    }
    const result = (await response.json()) as {text?: unknown};
    return typeof result.text === 'string' ? result.text : '';
  } catch (error) {
    if (signal.aborted) {
      throw new AudioError('transcription_failed', 'Запрос отменён');
    }
    console.warn(
      'GigaAM unavailable:',
      error instanceof Error ? error.message : 'Unknown error',
    );
    throw new AudioError('transcription_failed', 'Не удалось распознать речь');
  }
};
