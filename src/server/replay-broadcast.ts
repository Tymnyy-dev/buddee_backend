import {randomUUID, timingSafeEqual} from 'node:crypto';
import {WebSocket} from 'ws';
import type {IncomingMessage} from 'node:http';
import {priceReplayEvent} from '../orders/replay-pricing.js';
import {isRecord} from './auth.js';
import {send, startSession} from './session.js';

export const watchProtocol = 'buddee.replay.watch.v1';
export const publishProtocol = 'buddee.replay.publish.v1';
const key = process.env.REPLAY_DRIVER_KEY;

type Status = 'running' | 'paused' | 'done' | 'stopped' | 'interrupted';

interface Run {
  id: string;
  owner?: WebSocket;
  driverId: string;
  shiftId: string;
  status: Status;
  events: Record<string, unknown>[];
  decisions: Map<string, ReplayDecision>;
  /** Stable "Заказ №N" per order id, issued at first appearance in a snapshot. */
  numbers: Map<string, number>;
}

/** The driver's answer to an offer of the shared replay. */
export interface ReplayDecision {
  decision: 'accept' | 'decline';
  price?: number;
}

interface Selection {
  id: string;
  driverId: string;
  shiftId: string;
  start: string;
  dataset?: string;
  speed: number;
}

let prepared: Selection | undefined;
let starting = false;

/** Locks the selected shift until the simulator acknowledges the start. */
export function reservePreparedReplay(id: string) {
  if (starting || current?.owner || prepared?.id !== id) return undefined;
  starting = true;
  return {selection: prepared, release() { starting = false; }};
}

let current: Run | undefined;

/** Maps the account `replay-driver-707` to the simulator's driver `707`. */
export function simulatorDriverId(accountId: string) {
  return accountId.replace(/^replay-driver-/, '');
}

/** The shift the simulator announced or is playing, if any. */
export function selectedReplay() {
  const run = current?.owner ? current : undefined;
  if (run) return {driverId: run.driverId, selectionId: prepared?.id, running: true};
  return prepared
    ? {driverId: prepared.driverId, selectionId: prepared.id, running: false}
    : undefined;
}

/** Whether the driver's shift is being played right now. */
export function replayRunning(accountId: string) {
  return current?.owner !== undefined &&
    current.driverId === simulatorDriverId(accountId);
}

/** Resolves once no run is active, or `false` after `timeoutMs`. */
export async function waitForReplayStop(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (current?.owner || starting) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

function latestOrderIds(run: Run) {
  for (let index = run.events.length - 1; index >= 0; index--) {
    const event = run.events[index]!;
    if (event.type !== 'feed_snapshot' || !isRecord(event.data)) continue;
    const orders = event.data.orders;
    return new Set(Array.isArray(orders)
      ? orders.flatMap((order) => isRecord(order) && order.id != null ? [String(order.id)] : [])
      : []);
  }
  return new Set<string>();
}

/**
 * Adds a stable `feedNumber` to every order of a feed snapshot. Numbers are
 * issued once per run in snapshot order and never reused or renumbered, so a
 * spoken number keeps naming the same order while the feed reshuffles.
 */
function numberSnapshot(run: Run, event: Record<string, unknown>) {
  if (event.type !== 'feed_snapshot' || !isRecord(event.data) ||
      !Array.isArray(event.data.orders)) return event;
  const orders = event.data.orders.map((order: unknown) => {
    if (!isRecord(order) || order.id == null) return order;
    const id = String(order.id);
    let number = run.numbers.get(id);
    if (number === undefined) {
      number = run.numbers.size + 1;
      run.numbers.set(id, number);
    }
    return {...order, feedNumber: number};
  });
  return {...event, data: {...event.data, orders}};
}

/** Records the driver's answer to an order of the current feed snapshot. */
export function decideReplayOffer(
  accountId: string,
  target: string | {feedNumber: number},
  decision: ReplayDecision,
) {
  const run = current;
  if (!run?.owner || run.driverId !== simulatorDriverId(accountId)) return 'shift_inactive';
  const orderId = typeof target === 'string'
    ? target
    : [...run.numbers].find(([, number]) => number === target.feedNumber)?.[0];
  if (orderId === undefined) return 'order_unavailable';
  if (!latestOrderIds(run).has(orderId)) return 'order_unavailable';
  if (run.decisions.has(orderId)) return 'already_decided';
  run.decisions.set(orderId, decision);
  notify();
  return 'ok';
}

const watchers = new Set<() => void>();

function notify() {
  for (const watch of watchers) watch();
}

/** Authenticates the simulator service independently of driver accounts. */
export function replayPublisherAllowed(request: IncomingMessage) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? '')?.[1];
  return !!key && !!token &&
    timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(token, 'hex'));
}

function message(raw: string) {
  try {
    const input: unknown = JSON.parse(raw);
    return isRecord(input) ? input : undefined;
  } catch {
    return undefined;
  }
}

function finish(run: Run, status: Status) {
  run.owner = undefined;
  run.status = status;
  notify();
}

/** Accepts the global run and acknowledges each ordered frame from the simulator. */
export function startReplayPublisher(ws: WebSocket) {
  ws.once('close', () => {
    if (current?.owner === ws) finish(current, 'interrupted');
  });
  startSession(ws, undefined, async (raw, binary) => {
    const input = !binary && message(raw.toString());
    function reply(status: number) {
      send(ws, {type: 'publish_ack', status});
    }
    if (!input) return reply(400);
    if (input.type === 'publish_prepare') {
      if (starting || current?.owner) return reply(409);
      if (typeof input.id !== 'string' || typeof input.driverId !== 'string' ||
          typeof input.shiftId !== 'string' || typeof input.start !== 'string' ||
          typeof input.speed !== 'number' ||
          (input.dataset !== undefined && typeof input.dataset !== 'string')) return reply(400);
      const {id, driverId, shiftId, start, speed, dataset} = input;
      prepared = {id, driverId, shiftId, start, speed, dataset};
      notify();
    } else if (input.type === 'publish_start') {
      if (current?.owner) return reply(409);
      if (typeof input.driverId !== 'string' || typeof input.shiftId !== 'string') {
        return reply(400);
      }
      current = {
        id: randomUUID(), owner: ws, driverId: input.driverId,
        shiftId: input.shiftId, status: 'running', events: [],
        decisions: new Map(), numbers: new Map(),
      };
      notify();
    } else {
      const run = current;
      if (run?.owner !== ws) return reply(409);
      if (input.type === 'publish_event' && isRecord(input.event)) {
        const event = await priceReplayEvent(input.event);
        if (run.owner !== ws || ws.readyState !== WebSocket.OPEN) return;
        run.events.push(numberSnapshot(run, event));
        notify();
      } else if (input.type === 'publish_state') {
        const status = input.status;
        if (status === 'running' || status === 'paused') {
          run.status = status;
          notify();
        } else if (status === 'done' || status === 'stopped' || status === 'interrupted') {
          finish(run, status);
        } else {
          return reply(400);
        }
      } else {
        return reply(400);
      }
    }
    reply(200);
  });
}

/** Streams a run to an anonymous browser, replaying events after its cursor. */
export function startReplayWatcher(ws: WebSocket) {
  let subscribed = false;
  let runId: string | undefined;
  let cursor = 0;
  let state: string | undefined;
  let pumping = false;

  async function pump() {
    if (!subscribed || pumping) return;
    pumping = true;
    try {
      while (ws.readyState === WebSocket.OPEN) {
        const run = current;
        if (runId !== run?.id) {
          runId = run?.id;
          cursor = 0;
        }
        const nextState = JSON.stringify({
          type: 'broadcast_state', runId: runId ?? null,
          status: run?.status ?? 'waiting',
          prepared: prepared ? {id: prepared.id, driverId: prepared.driverId,
            shiftId: prepared.shiftId, start: prepared.start} : null,
          driverId: run?.driverId, shiftId: run?.shiftId,
          decisions: Object.fromEntries(run?.decisions ?? []),
        });
        const frame = state !== nextState
          ? nextState
          : run && cursor < run.events.length
            ? JSON.stringify({
              type: 'replay_event', runId, sequence: cursor + 1, event: run.events[cursor],
            })
            : undefined;
        if (frame === undefined) break;
        if (frame === nextState) state = frame;
        else cursor++;
        await new Promise<void>((resolve, reject) => {
          ws.send(frame, error => error ? reject(error) : resolve());
        });
      }
    } catch {
      ws.terminate();
    } finally {
      pumping = false;
    }
  }

  const watch = () => void pump();
  ws.once('close', () => watchers.delete(watch));
  startSession(ws, undefined, async (raw, binary) => {
    const input = !binary && message(raw.toString());
    if (subscribed || !input || input.type !== 'watch_replay') {
      ws.close(1008, 'Expected one watch_replay command');
      return;
    }
    if (current && input.runId === current.id && typeof input.after === 'number' &&
        Number.isSafeInteger(input.after) && input.after >= 0 &&
        input.after <= current.events.length) {
      runId = current.id;
      cursor = input.after;
    }
    subscribed = true;
    watchers.add(watch);
    watch();
  });
}
