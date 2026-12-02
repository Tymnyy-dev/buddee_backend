import {Worker} from 'node:worker_threads';

/** Whether driver utterances may use the inference worker. */
export const languageEnabled = process.env.LLM_ENABLED === '1';

/**
 * How a phrase is matched to a function: `fusion` combines the lexical and
 * semantic rankings and needs no generative model; `model` also asks the
 * local language model to choose between candidates (`LLM_ENGINE=model`).
 */
export function languageEngine() {
  return process.env.LLM_ENGINE === 'model' ? 'model' : 'fusion';
}

/** Default inference deadline in milliseconds (`LLM_TIMEOUT_MS` overrides). */
export const inferenceTimeout = positiveNumber(process.env.LLM_TIMEOUT_MS, 30_000);

/** Time an abandoned inference may run before the worker is replaced. */
const orphanLimit = 120_000;

/** Deadline for the first request, which may download and load the model. */
export const warmupTimeout = positiveNumber(
  process.env.LLM_WARMUP_TIMEOUT_MS,
  300_000,
);

function positiveNumber(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Signature for cancellable command inference. */
export type Generate = (
  prompt: string,
  signal: AbortSignal,
  allowed: string[],
  timeoutMs?: number,
) => Promise<string>;

/** Inference failure that can be reported to the driver. */
export class InferenceError extends Error {}
interface Job {
  prompt: string;
  allowed: string[];
  signal: AbortSignal;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  abort: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** Creates an inference queue backed by a replaceable worker. */
export function createGenerator(
  workerFactory = () => new Worker(new URL('./worker.js', import.meta.url)),
  timeout = inferenceTimeout,
): Generate {
  const waiting: Job[] = [];
  let active: Job | undefined;
  let worker: Worker | undefined;
  let restarting = false;
  // Воркер ещё считает ответ для задачи, которую уже отменили или не дождались.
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
    const running = active === job;
    if (!running) {
      const index = waiting.indexOf(job);
      if (index === -1) {
        return;
      }
      waiting.splice(index, 1);
    } else {
      active = undefined;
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
    // роняет весь процесс. Отвечаем водителю сразу, а воркеру даём доработать.
    // Если он не отвечает слишком долго, перезапускаем его как крайнюю меру.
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
            finish(active, new InferenceError('Модель сейчас недоступна.'));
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
            // Ошибка генерации не портит воркер: оставляем его с загруженной
            // моделью, иначе следующий запрос снова грузит веса.
            finish(
              active,
              new InferenceError(
                'Модель сейчас недоступна. Проверьте кэш модели на сервере.',
              ),
            );
          }
        });
        current.unref();
      }
      worker.postMessage({prompt: job.prompt, allowed: job.allowed});
    } catch {
      worker = undefined;
      finish(job, new InferenceError('Не удалось запустить модель.'));
    }
  }

  return (prompt, signal, allowed, timeoutMs = timeout) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        return reject(new InferenceError('Запрос отменён.'));
      }
      if (waiting.length >= 4) {
        return reject(new InferenceError('Модель занята. Попробуйте ещё раз.'));
      }
      const job: Job = {
        prompt,
        allowed,
        signal,
        resolve,
        reject,
        abort: () => stop(job, new InferenceError('Запрос отменён.')),
      };
      job.timer = setTimeout(
        () => stop(job, new InferenceError('Истекло время ожидания модели.')),
        timeoutMs,
      );
      signal.addEventListener('abort', job.abort, {once: true});
      waiting.push(job);
      next();
    });
}

/** Runs inference through the process-wide worker queue. */
export const generate = createGenerator();

/** Loads the model before the first driver request so it does not stall. */
export async function warmUpLanguage(run: Generate = generate) {
  if (!languageEnabled || languageEngine() !== 'model') {
    return;
  }
  const started = performance.now();
  try {
    await run(
      'Определи цель фразы водителя. Ответ только в JSON: {"name":"clarify"}.',
      new AbortController().signal,
      [],
      warmupTimeout,
    );
    console.info(
      'Language model ready in',
      Math.round(performance.now() - started),
      'ms',
    );
  } catch (error) {
    console.warn(
      'Language model warm-up failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );
  }
}
