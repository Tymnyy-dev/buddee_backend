import {priceReplaySnapshot} from '../orders/replay-pricing.js';
import type {Actor} from '../domain/request.js';
import {configuredDriver} from '../server/auth.js';
import {InvalidInput} from './input.js';

interface ReplayFeed {
  target: string;
  snapshot?: Record<string, unknown>;
}

const feeds = new Map<string, ReplayFeed>();
type Listener = (snapshot: Record<string, unknown> | null) => void;
const listeners = new Map<string, Set<Listener>>();

/** Subscribes a device to its account's replay and sends its current state. */
export function subscribeReplay(id: string, listener: Listener) {
  const subscribers = listeners.get(id) ?? new Set<Listener>();
  subscribers.add(listener);
  listeners.set(id, subscribers);
  publishTo(id, listener);
  return () => {
    subscribers.delete(listener);
    if (!subscribers.size) listeners.delete(id);
  };
}

function publishTo(id: string, listener: Listener) {
  const feed = feeds.get(id);
  listener(feed ? feed.snapshot ?? {orders: []} : null);
}

function publish(id: string) {
  for (const listener of listeners.get(id) ?? []) publishTo(id, listener);
}

/** Reads the complete snapshot for a driver's active replay. */
export function replayFeed(actor: Actor) {
  return feeds.get(actor.id);
}

/** Owns an isolated replay for the lifetime of a simulator connection. */
export class ReplayPublisher {
  private feed?: ReplayFeed;

  async handle(
    actor: Actor | undefined,
    type: 'replay_start' | 'replay_feed' | 'replay_end',
    ts: string,
    payload: Record<string, unknown>,
  ) {
    if (!actor?.historical) {
      throw new InvalidInput('Требуется авторизация симулятора');
    }
    if (type === 'replay_start') {
      const target = payload.target;
      if (typeof target !== 'string' || !configuredDriver(target)) {
        throw new InvalidInput('Аккаунт устройства не найден');
      }
      if (this.feed || feeds.has(target)) {
        throw new InvalidInput('Прогон уже запущен');
      }
      this.feed = {target};
      feeds.set(target, this.feed);
      publish(target);
    } else {
      if (!this.feed) throw new InvalidInput('Требуется replay_start');
      if (type === 'replay_end') {
        this.close();
      } else {
        if (!Array.isArray(payload.orders)) {
          throw new InvalidInput('Ожидается полный снимок ленты');
        }
        const feed = this.feed;
        const snapshot = await priceReplaySnapshot(payload);
        if (this.feed !== feed) return {status: 'ok'};
        feed.snapshot = {...snapshot, replay_ts: ts};
        publish(feed.target);
      }
    }
    return {status: 'ok'};
  }

  close() {
    if (this.feed) {
      const {target} = this.feed;
      feeds.delete(target);
      this.feed = undefined;
      publish(target);
    }
  }
}
