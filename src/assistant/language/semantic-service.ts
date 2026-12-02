import {createServer} from 'node:http';
import {env, pipeline} from '@huggingface/transformers';
import {OFF_TOPIC, offTopicExamples, russianExamples} from './examples.js';
import {trainSemanticClassifier} from './semantic.js';

env.allowRemoteModels = false;
const model = process.env.LLM_SEMANTIC_MODEL ?? '/models/minilm';
let ready: ReturnType<typeof load> | undefined;
let busy = false;

async function load() {
  const pipe = await pipeline('feature-extraction', model, {
    dtype: 'int8',
    device: 'cpu',
    session_options: {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      graphOptimizationLevel: 'basic',
      enableCpuMemArena: false,
      enableMemPattern: false,
    },
  });
  const embed = async (text: string) =>
    (
      await pipe(text, {
        pooling: 'mean',
        normalize: true,
      })
    ).data as Float32Array;
  try {
    const examples = [];
    for (const [name, phrases] of Object.entries(russianExamples)) {
      for (const text of phrases) {
        examples.push({name, vector: await embed(text)});
      }
    }
    for (const text of offTopicExamples) {
      examples.push({name: OFF_TOPIC, vector: await embed(text)});
    }
    const rank = trainSemanticClassifier(examples);
    return async (text: string) => rank(await embed(text));
  } catch (error) {
    await pipe.dispose();
    throw error;
  }
}

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.end('ok');
    return;
  }
  if (req.method !== 'POST' || req.url !== '/rank') {
    res.writeHead(404).end();
    return;
  }
  if (busy) {
    res.writeHead(503).end();
    return;
  }
  busy = true;
  try {
    let input = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      input += chunk;
      if (input.length > 4096) {
        res.writeHead(413).end();
        return;
      }
    }
    let body: unknown;
    try {
      body = JSON.parse(input);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (
      !body ||
      typeof body !== 'object' ||
      !('text' in body) ||
      typeof body.text !== 'string' ||
      !body.text.trim() ||
      body.text.length > 500
    ) {
      res.writeHead(400).end();
      return;
    }
    const rank = await (ready ??= load().catch((error) => {
      ready = undefined;
      throw error;
    }));
    const candidates = await rank(body.text);
    res
      .writeHead(200, {'Content-Type': 'application/json'})
      .end(JSON.stringify({candidates}));
  } catch (error) {
    console.error(
      'MiniLM shadow failed:',
      error instanceof Error ? error.message : 'Unknown error',
    );
    res.writeHead(503).end();
  } finally {
    busy = false;
  }
});
server.requestTimeout = 10_000;
server.listen(
  Number(process.env.LLM_SEMANTIC_PORT ?? 8081),
  process.env.LLM_SEMANTIC_HOST ?? '127.0.0.1',
);
