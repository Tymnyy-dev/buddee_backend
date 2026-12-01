import {parentPort} from 'node:worker_threads';
import {env, pipeline} from '@huggingface/transformers';
import {StructuredOutputProcessor} from '@huggingface/transformers-structured-output';

if (!parentPort) {
  throw new Error('Expected worker port');
}
const port = parentPort;
if (process.env.LLM_CACHE_DIR) {
  env.cacheDir = process.env.LLM_CACHE_DIR;
}
if (process.env.LLM_OFFLINE === '1') {
  env.allowRemoteModels = false;
}
const model = process.env.LLM_MODEL || 'onnx-community/Qwen3-0.6B-ONNX';
let generator: ReturnType<typeof loadGenerator> | undefined;

function loadGenerator() {
  return pipeline('text-generation', model, {
    dtype: 'q8',
    device: 'cpu',
    session_options: {
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'basic',
      enableCpuMemArena: false,
      enableMemPattern: false,
    },
  });
}

port.on(
  'message',
  async ({prompt, allowed}: {prompt: string; allowed: string[]}) => {
    try {
      const run = await (generator ??= loadGenerator());
      const processor = new StructuredOutputProcessor(run.tokenizer, {
        type: 'json_schema',
        json_schema: {
          type: 'object',
          properties: {name: {type: 'string', enum: [...allowed, 'clarify']}},
          required: ['name'],
          additionalProperties: false,
        },
      });
      const answer = await run(
        [
          {
            role: 'system',
            content:
              'Ты выбираешь функцию для приложения такси. Верни только один JSON-объект.',
          },
          {role: 'user', content: prompt},
        ],
        {
          max_new_tokens: 32,
          do_sample: false,
          logits_processor: processor,
          tokenizer_encode_kwargs: {enable_thinking: false},
        },
      );
      const chat = answer[0]?.generated_text;
      const message = typeof chat === 'string' ? chat : chat?.at(-1)?.content;
      port.postMessage({text: typeof message === 'string' ? message : ''});
    } catch (error) {
      console.error(
        'Local language model failed:',
        error instanceof Error ? error.message : 'Unknown error',
      );
      port.postMessage({error: true});
    }
  },
);
