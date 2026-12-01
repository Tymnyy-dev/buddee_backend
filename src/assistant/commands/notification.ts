import type {AssistantContext} from '../context.js';
import {recommendations} from '../evaluate.js';
import {integer, parseOrder, record} from '../input.js';

/** Processes an order notification for the current driver. */
export function notification(
  context: AssistantContext,
  payload: Record<string, unknown>,
  ts: string,
) {
  const orderId = integer(payload.order_id, 'order_id', 1);
  const details =
    payload.order === null ? context.feed.get(orderId) : record(payload.order);
  const order = parseOrder({
    to_zone: null,
    trip_distance_m: null,
    trip_duration_s: null,
    ...details,
    order_id: orderId,
    pickup_m: payload.pickup_m,
    passenger_price: payload.price,
  });
  const ttl = integer(payload.ttl_s, 'ttl_s', 1, 3600);
  context.notification = {
    order,
    expiresAt: Date.parse(ts.replace(' ', 'T') + 'Z') + ttl * 1000,
  };
  return recommendations(context, [order], ts);
}
