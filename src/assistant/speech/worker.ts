import {availableParallelism} from 'node:os';
import {parentPort} from 'node:worker_threads';
import {env, pipeline} from '@huggingface/transformers';

if (!parentPort) {
  throw new Error('Expected worker port');
}
const port = parentPort;
if (process.env.LLM_CACHE_DIR) {
  env.cacheDir = process.env.LLM_CACHE_DIR;
}
// Отдельный флаг: на сервере языковая модель лежит локально (`LLM_OFFLINE=1`),
// а Whisper скачивается с Hugging Face при первом запуске.
if (process.env.WHISPER_OFFLINE === '1') {
  env.allowRemoteModels = false;
}
const configuredThreads = Number(process.env.WHISPER_THREADS);
const threads =
  Number.isInteger(configuredThreads) && configuredThreads > 0
    ? configuredThreads
    : Math.min(4, availableParallelism());
const model = process.env.WHISPER_MODEL || 'onnx-community/whisper-base';
// Квантованный энкодер Whisper заметно портит распознавание, поэтому по
// умолчанию он остаётся в fp32, а декодер квантуется до q8.
const encoderDtype = process.env.WHISPER_ENCODER_DTYPE || 'fp32';
const decoderDtype = process.env.WHISPER_DECODER_DTYPE || 'q8';
let transcriber: ReturnType<typeof loadTranscriber> | undefined;

function loadTranscriber() {
  return pipeline('automatic-speech-recognition', model, {
    dtype: {
      encoder_model: encoderDtype,
      decoder_model_merged: decoderDtype,
    } as never,
    device: 'cpu',
    session_options: {
      intraOpNumThreads: threads,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'basic',
      enableCpuMemArena: false,
      enableMemPattern: false,
    },
  });
}

port.on('message', async ({samples}: {samples: Float32Array}) => {
  try {
    const run = await (transcriber ??= loadTranscriber().catch((error) => {
      // Неудачная загрузка не должна кэшироваться навсегда.
      transcriber = undefined;
      throw error;
    }));
    const result = await run(samples, {
      language: 'russian',
      task: 'transcribe',
      return_timestamps: false,
      do_sample: false,
      num_beams: 1,
      max_new_tokens: 64,
    });
    const first = Array.isArray(result) ? result[0] : result;
    port.postMessage({text: typeof first?.text === 'string' ? first.text : ''});
  } catch (error) {
    console.error(
      'Whisper failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );
    port.postMessage({error: true});
  }
});
