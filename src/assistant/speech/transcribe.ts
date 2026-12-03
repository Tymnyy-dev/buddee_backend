import {Worker} from 'node:worker_threads';
import {AudioError} from './errors.js';
import {asrEngine, transcribeGigaam} from './gigaam-client.js';
import {sampleRate} from './opus.js';

/** Включает распознавание речи на сервере (`WHISPER_ENABLED=1`). */
export const speechEnabled = process.env.WHISPER_ENABLED === '1';

function positiveNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Срок распознавания одной фразы в миллисекундах (`WHISPER_TIMEOUT_MS`). */
export const transcribeTimeout = positiveNumber(
  process.env.WHISPER_TIMEOUT_MS,
  20_000,
);
/** Срок первого запроса, которому может понадобиться скачать модель. */
export const speechWarmupTimeout = positiveNumber(
  process.env.WHISPER_WARMUP_TIMEOUT_MS,
  300_000,
);
/** Время, которое брошенная задача может занимать воркер до его замены. */
const orphanLimit = 300_000;
const queueLimit = 4;

/** Распознаёт 16-кГц сэмплы; передаёт буфер воркеру, сэмплы после вызова пусты. */
export type Transcribe = (
  samples: Float32Array,
  signal: AbortSignal,
  timeoutMs?: number,
) => Promise<string>;

interface Job {
  samples: Float32Array;
  signal: AbortSignal;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  abort: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** Создаёт очередь распознавания поверх заменяемого воркера. */
export function createTranscriber(
  workerFactory = () => new Worker(new URL('./worker.js', import.meta.url)),
  timeout = transcribeTimeout,
): Transcribe {
  const waiting: Job[] = [];
  let active: Job | undefined;
  let worker: Worker | undefined;
  let restarting = false;
  // Воркер ещё считает задачу, которую уже отменили или не дождались.
  let orphaned = false;
  let orphanTimer: ReturnType<typeof setTimeout> | undefined;

  function release() {
    orphaned = false;
    clearTimeout(orphanTimer);
    next();
  }

  function restart() {
    restarting = true;
    orphaned = false;
    clearTimeout(orphanTimer);
    const old = worker;
    worker = undefined;
    void (old?.terminate() ?? Promise.resolve()).finally(() => {
      restarting = false;
      next();
    });
  }

  function finish(job: Job, error?: Error, text?: string) {
    if (active === job) {
      active = undefined;
    } else {
      const index = waiting.indexOf(job);
      if (index === -1) {
        return;
      }
      waiting.splice(index, 1);
    }
    clearTimeout(job.timer);
    job.signal.removeEventListener('abort', job.abort);
    if (error) {
      job.reject(error);
    } else {
      job.resolve(text ?? '');
    }
    next();
  }

  function stop(job: Job, error: Error) {
    if (active !== job) {
      finish(job, error);
      return;
    }
    // Завершать воркер во время нативного инференса нельзя: onnxruntime
    // роняет весь процесс. Освобождаем клиента сразу, воркеру даём доработать.
    orphaned = true;
    orphanTimer = setTimeout(restart, orphanLimit);
    orphanTimer.unref();
    finish(job, error);
  }

  function next() {
    if (active || restarting || orphaned) {
      return;
    }
    const job = waiting.shift();
    if (!job) {
      return;
    }
    active = job;
    try {
      if (!worker) {
        const current = workerFactory();
        worker = current;
        const lost = () => {
          if (worker !== current) {
            return;
          }
          worker = undefined;
          orphaned = false;
          clearTimeout(orphanTimer);
          if (active) {
            finish(
              active,
              new AudioError('transcription_failed', 'Распознавание недоступно'),
            );
          } else {
            next();
          }
        };
        current.on('error', lost);
        current.on('exit', lost);
        current.on('message', (data) => {
          if (worker !== current) {
            return;
          }
          if (orphaned) {
            release();
            return;
          }
          if (!active) {
            return;
          }
          if (typeof data?.text === 'string') {
            finish(active, undefined, data.text);
          } else {
            // Ошибка распознавания не портит воркер: модель остаётся загружена.
            finish(
              active,
              new AudioError('transcription_failed', 'Не удалось распознать речь'),
            );
          }
        });
        current.unref();
      }
      worker.postMessage({samples: job.samples}, [job.samples.buffer as ArrayBuffer]);
    } catch {
      worker = undefined;
      finish(
        job,
        new AudioError('transcription_failed', 'Не удалось запустить распознавание'),
      );
    }
  }

  return (samples, signal, timeoutMs = timeout) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        return reject(new AudioError('transcription_failed', 'Запрос отменён'));
      }
      if (waiting.length >= queueLimit) {
        return reject(
          new AudioError('audio_busy', 'Распознавание занято, повторите запись'),
        );
      }
      const job: Job = {
        samples,
        signal,
        resolve,
        reject,
        abort: () =>
          stop(job, new AudioError('transcription_failed', 'Запрос отменён')),
      };
      job.timer = setTimeout(
        () =>
          stop(
            job,
            new AudioError('transcription_failed', 'Истекло время распознавания'),
          ),
        timeoutMs,
      );
      signal.addEventListener('abort', job.abort, {once: true});
      waiting.push(job);
      next();
    });
}

/** Общая для процесса очередь распознавания. */
export const transcribe: Transcribe =
  asrEngine === 'gigaam' ? transcribeGigaam : createTranscriber();

/** Загружает модель заранее, чтобы первая фраза водителя не ждала. */
export async function warmUpSpeech(run: Transcribe = transcribe) {
  if (!speechEnabled) {
    return;
  }
  const started = performance.now();
  try {
    await run(
      new Float32Array(sampleRate),
      new AbortController().signal,
      speechWarmupTimeout,
    );
    console.info(
      'Speech model ready in',
      Math.round(performance.now() - started),
      'ms',
    );
  } catch (error) {
    console.warn(
      'Speech model warm-up failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );
  }
}
