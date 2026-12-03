import {createHash} from 'node:crypto';
import {commandFromSpeech, commandGrammar} from './vosk-grammar.js';

const base = (() => {
  const configured = process.env.VOSK_URL;
  if (process.env.VOSK_ENABLED !== '1' || !configured) {
    return undefined;
  }
  try {
    const address = new URL(configured);
    if (address.protocol === 'http:' || address.protocol === 'https:') {
      return address;
    }
  } catch {
    /* Неверный адрес выключает быстрый путь. */
  }
  console.warn('Invalid VOSK_URL');
  return undefined;
})();

/** Срок ответа Vosk, после которого аудио уходит в Whisper (`VOSK_TIMEOUT_MS`). */
const TIMEOUT_MS = (() => {
  const value = Number(process.env.VOSK_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 1500;
})();

const grammar = JSON.stringify(commandGrammar());
const grammarId = createHash('sha256').update(grammar).digest('hex').slice(0, 16);

/**
 * Распознаёт 16-кГц сэмплы по грамматике команд. Возвращает фразу для
 * обработчика команд или `null`, если это не команда или сервис недоступен.
 */
export type RecognizeCommand = (
  samples: Float32Array,
  signal: AbortSignal,
) => Promise<string | null>;

function toPcm16(samples: Float32Array) {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]!));
    pcm.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return pcm;
}

async function send(
  path: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(new URL(path, base), {
    ...init,
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  });
}

async function uploadGrammar(signal: AbortSignal) {
  const response = await send(
    `/grammar/${grammarId}`,
    {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: grammar,
    },
    signal,
  );
  return response.ok;
}

/** Включён ли быстрый путь Vosk. */
export const voskEnabled = base !== undefined;

/** Отправляет аудио в Python-сервис Vosk; любая ошибка означает «не команда». */
export const recognizeCommand: RecognizeCommand = async (samples, signal) => {
  if (!base || signal.aborted) {
    return null;
  }
  try {
    const body = toPcm16(samples);
    const request = () =>
      send(
        '/recognize',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Grammar-Id': grammarId,
          },
          body,
        },
        signal,
      );
    let response = await request();
    if (response.status === 412) {
      // Сервис перезапустился и не знает грамматику: отправляем и повторяем.
      if (!(await uploadGrammar(signal))) {
        return null;
      }
      response = await request();
    }
    if (!response.ok) {
      return null;
    }
    const result = (await response.json()) as {text?: unknown};
    return typeof result.text === 'string'
      ? (commandFromSpeech(result.text) ?? null)
      : null;
  } catch (error) {
    if (!signal.aborted) {
      console.warn(
        'Vosk unavailable:',
        error instanceof Error ? error.message : 'Unknown error',
      );
    }
    return null;
  }
};
