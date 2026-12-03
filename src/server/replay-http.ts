import type {IncomingMessage, ServerResponse} from 'node:http';
import type {WebSocket} from 'ws';
import {pipeline} from 'node:stream/promises';
import {TextDecoder} from 'node:util';
import {priceReplayEvent, priceReplaySnapshot} from '../orders/replay-pricing.js';
import {isRecord, serviceAuthorized} from './auth.js';
import {reservePreparedReplay} from './replay-broadcast.js';
import {send, startSession} from './session.js';

const simulatorOrigin = process.env.REPLAY_SIMULATOR_URL ?? 'http://simulator:8090';
const replayKey = process.env.REPLAY_DRIVER_KEY;
const parameters = ['dataset', 'driverId', 'shiftId', 'page', 'speed'];

async function* chunks(body: NonNullable<Response['body']>) {
  const reader = body.getReader();
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Selects the read-only replay protocol on the existing assistant endpoint. */
export const replayProtocol = 'buddee.replay.v1';

async function simulatorResponse(
  query: URLSearchParams,
  controller: AbortController,
  full = false,
) {
  const url = new URL('/internal/replay', simulatorOrigin);
  for (const name of parameters) {
    const value = query.get(name);
    if (value !== null) url.searchParams.set(name, value);
  }
  if (full) url.searchParams.set('format', 'events');
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    return await fetch(url, {
      headers: {Authorization: `Bearer ${replayKey}`},
      redirect: 'error',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function* replayFrames(body: NonNullable<Response['body']>) {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of chunks(body)) {
    pending += decoder.decode(chunk, {stream: true});
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (!line) {
        yield '';
        continue;
      }
      const frame: unknown = JSON.parse(line);
      if (isRecord(frame) && frame.type === 'replay_event' && isRecord(frame.event)) {
        yield JSON.stringify({...frame, event: await priceReplayEvent(frame.event)});
      } else if (isRecord(frame) && frame.type === 'snapshot' && isRecord(frame.snapshot)) {
        yield JSON.stringify({...frame, snapshot: await priceReplaySnapshot(frame.snapshot)});
      } else {
        yield line;
      }
    }
  }
}

function readReplayRequest(text: string) {
  const data: unknown = JSON.parse(text);
  if (!isRecord(data) || data.type !== 'replay_run' ||
      typeof data.driverId !== 'string' || typeof data.shiftId !== 'string') {
    throw new Error('Expected replay_run with driverId and shiftId');
  }
  const query = new URLSearchParams({driverId: data.driverId, shiftId: data.shiftId});
  if (data.dataset !== undefined) {
    if (typeof data.dataset !== 'string') throw new Error('Invalid dataset');
    query.set('dataset', data.dataset);
  }
  if (data.speed !== undefined) {
    if (typeof data.speed !== 'number') throw new Error('Invalid speed');
    query.set('speed', String(data.speed));
  }
  return query;
}

/** Runs one isolated timeline on a socket that only has replay permissions. */
export function startReplaySocket(ws: WebSocket) {
  const controller = new AbortController();
  ws.once('close', () => controller.abort());
  startSession(ws, undefined, async (raw, binary) => {
    let query: URLSearchParams;
    try {
      if (binary) throw new Error('Expected text');
      query = readReplayRequest(raw.toString());
    } catch {
      send(ws, {type: 'error', status: 400});
      return;
    }
    if (!replayKey) {
      send(ws, {type: 'error', status: 503});
      ws.close();
      return;
    }

    try {
      const upstream = await simulatorResponse(query, controller, true);
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel();
        send(ws, {type: 'error', status: upstream.status === 401 ? 502 : upstream.status});
        return;
      }
      for await (const frame of replayFrames(upstream.body)) {
        if (!frame) continue;
        await new Promise<void>((resolve, reject) => {
          ws.send(frame, error => error ? reject(error) : resolve());
        });
      }
    } catch {
      send(ws, {type: 'error', status: 502});
    } finally {
      controller.abort();
      ws.close();
    }
  });
}

/** Result of asking the simulator to play the prepared shift. */
export interface ReplayStart {
  status: number;
  body?: string;
  contentType?: string;
}

/** Starts the prepared shift; 409 when the selection changed or a run is active. */
export async function startPreparedReplay(selectionId: string): Promise<ReplayStart> {
  const reservation = reservePreparedReplay(selectionId);
  if (!reservation) return {status: 409};
  const {selection} = reservation;
  try {
    const upstream = await fetch(new URL('/api/run', simulatorOrigin), {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: `Bearer ${replayKey}`},
      body: JSON.stringify({
        driverId: selection.driverId, shiftId: selection.shiftId, dataset: selection.dataset,
        speed: selection.speed, selectionId: selection.id, background: true,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    return {
      status: upstream.status,
      body: await upstream.text(),
      contentType: upstream.headers.get('Content-Type') ?? 'application/json',
    };
  } catch {
    return {status: 502};
  } finally {
    reservation.release();
  }
}

/** Starting and stopping the shared run acts for every viewer: require the service token. */
function serviceRequest(request: IncomingMessage, response: ServerResponse) {
  if (!serviceAuthorized(request.headers.authorization)) {
    response.writeHead(401, {'WWW-Authenticate': 'Bearer'}).end();
    return false;
  }
  return true;
}

async function startSharedReplay(request: IncomingMessage, response: ServerResponse) {
  if (!serviceRequest(request, response)) return;
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    response.writeHead(403).end();
    return;
  }
  let input: unknown;
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 4096) {
        response.writeHead(413).end();
        return;
      }
    }
    input = JSON.parse(body);
  } catch {
    response.writeHead(400).end();
    return;
  }
  if (!isRecord(input) || typeof input.selectionId !== 'string') {
    response.writeHead(400).end();
    return;
  }
  const result = await startPreparedReplay(input.selectionId);
  if (result.body === undefined) {
    response.writeHead(result.status).end();
    return;
  }
  response.writeHead(result.status, {
    'Content-Type': result.contentType ?? 'application/json',
    'Cache-Control': 'no-store',
  }).end(result.body);
}

/** Asks the simulator to stop its active replay; failures are logged, never thrown. */
export async function stopReplay() {
  if (!replayKey) return false;
  try {
    const response = await fetch(new URL('/api/stop', simulatorOrigin), {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: `Bearer ${replayKey}`},
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.warn(`Simulator stop failed: ${response.status}`);
    return response.ok;
  } catch (error) {
    console.warn('Simulator stop failed', error);
    return false;
  }
}

/** Relays the public shift catalog and selected replay from the simulator. */
export async function serveReplay(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
) {
  if (request.method === 'POST') {
    await startSharedReplay(request, response);
    return;
  }
  if (request.method === 'DELETE') {
    if (!serviceRequest(request, response)) return;
    response.writeHead(await stopReplay() ? 204 : 502, {'Cache-Control': 'no-store'}).end();
    return;
  }
  if (request.method !== 'GET') {
    response.writeHead(405, {Allow: 'GET, POST, DELETE'}).end();
    return;
  }
  if (!replayKey) {
    response.writeHead(503).end();
    return;
  }

  const controller = new AbortController();
  response.once('close', () => controller.abort());
  try {
    const upstream = await simulatorResponse(url.searchParams, controller);
    response.writeHead(upstream.status === 401 ? 502 : upstream.status, {
      'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    if (upstream.body && upstream.ok && url.searchParams.has('shiftId')) {
      async function* lines(body: NonNullable<Response['body']>) {
        for await (const frame of replayFrames(body)) yield frame + '\n';
      }
      await pipeline(lines(upstream.body), response);
    } else if (upstream.body) await pipeline(chunks(upstream.body), response);
    else response.end();
  } catch {
    if (response.destroyed) return;
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end();
  }
}
