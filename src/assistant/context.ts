import type {EconomicsSettings} from '../pricing/model.js';
import {parseTs} from './input.js';
import type {Filters, Order} from './input.js';
import type {PendingChoice} from './language/choice.js';
import type {PendingConfirmation} from './language/confirmation.js';

/** Assistant response frame. The object type is assignable to a JSON record. */
export type WireReply = {
  type: string;
  reply_to_event_id?: string;
  ts?: string;
  payload: object;
};

/** Creates a fresh set of unrestricted order feed filters. */
export function defaultFilters(): Filters {
  return {min_price: null, max_pickup_m: null, excluded_zones: []};
}

/** Keeps the mutable shift and order state for one assistant session. */
export class AssistantContext {
  economics: EconomicsSettings | null = null;
  targetHourlyIncome: number | null = null;
  active = false;
  passenger = false;
  filters = defaultFilters();
  feed = new Map<number, Order>();
  notification: {order: Order; expiresAt: number} | null = null;
  lastRecommended: number | null = null;
  pendingConfirmation: PendingConfirmation | null = null;
  pendingChoice: PendingChoice | null = null;
  readonly decisions = new Set<number>();
  readonly announced = new Set<number>();
  readonly commandIds = new Set<string>();
  /** Cached order evaluations keyed by order id, see evaluate.ts. */
  readonly evaluations = new Map<number, {key: string; expires: number; result: object}>();
  /** Last skip reason sent per order, so repeats are not re-sent. */
  readonly reportedSkips = new Map<number, string>();

  reset() {
    this.economics = null;
    this.targetHourlyIncome = null;
    this.active = false;
    this.passenger = false;
    this.filters = defaultFilters();
    this.feed.clear();
    this.notification = null;
    this.lastRecommended = null;
    this.pendingConfirmation = null;
    this.pendingChoice = null;
    this.decisions.clear();
    this.announced.clear();
    this.commandIds.clear();
    this.evaluations.clear();
    this.reportedSkips.clear();
  }

  message(
    text: string,
    orderId: number | null = null,
    bid: number | null = null,
    action = 'info',
  ): WireReply {
    return {
      type: 'assistant_message',
      payload: {
        action,
        order_id: orderId,
        bid,
        text,
        speak: !this.passenger,
        has_audio: false,
        audio_mime: null,
      },
    };
  }

  skipped(items: {order_id: number; reason: string}[]): WireReply {
    return {type: 'orders_skipped', payload: {items}};
  }

  resolveOrder(ts: string, orderId?: number) {
    const notification = this.activeNotification(ts);
    const available = new Map(this.feed);
    // Уведомление может содержать цену, отличную от цены в ленте.
    if (notification) {
      available.set(notification.order_id, notification);
    }
    for (const id of this.decisions) {
      available.delete(id);
    }
    if (orderId !== undefined) {
      return {order: available.get(orderId), ambiguous: false};
    }

    const relevant = new Set(
      [notification?.order_id, this.lastRecommended].filter(
        (id): id is number => id != null && available.has(id),
      ),
    );
    const contextualId =
      relevant.size === 1
        ? relevant.values().next().value
        : relevant.size === 0 && available.size === 1
          ? available.keys().next().value
          : undefined;
    return {
      order:
        contextualId === undefined ? undefined : available.get(contextualId),
      ambiguous: contextualId === undefined && available.size > 1,
    };
  }

  activeNotification(ts: string) {
    const now = parseTs(ts);
    const notification = this.notification;
    return notification && now < notification.expiresAt
      ? notification.order
      : null;
  }
}
