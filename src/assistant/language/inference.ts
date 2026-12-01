import {Worker} from 'node:worker_threads';

/** Whether driver utterances may use the inference worker. */
export const languageEnabled = process.env.LLM_ENABLED === '1';

/** Default inference deadline in milliseconds. */
export const inferenceTimeout = 180_000;

/** Signature for cancellable command inference. */
export type Generate = (
  prompt: string,
  signal: AbortSignal,
  allowed: string[],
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
    restarting = true;
    const old = worker;
    worker = undefined;
    finish(job, error);
    void (old?.terminate() ?? Promise.resolve()).finally(() => {
      restarting = false;
      next();
    });
  }

  function next() {
    if (active || restarting) {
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
          if (active) {
            stop(active, new InferenceError('Модель сейчас недоступна.'));
          } else {
            worker = undefined;
          }
        };
        current.on('error', lost);
        current.on('exit', lost);
        current.on('message', (data) => {
          if (worker !== current || !active) {
            return;
          }
          if (typeof data?.text === 'string') {
            finish(active, undefined, data.text);
          } else {
            stop(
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
      stop(job, new InferenceError('Не удалось запустить модель.'));
    }
  }

  return (prompt, signal, allowed) =>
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
        timeout,
      );
      signal.addEventListener('abort', job.abort, {once: true});
      waiting.push(job);
      next();
    });
}

/** Runs inference through the process-wide worker queue. */
export const generate = createGenerator();
