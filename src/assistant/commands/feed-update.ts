import type {AssistantContext} from '../context.js';
import {recommendations} from '../evaluate.js';
import {InvalidInput, parseOrder} from '../input.js';

/** Replaces the order feed and evaluates newly available recommendations. */
export function feedUpdate(
  context: AssistantContext,
  payload: Record<string, unknown>,
  ts: string,
) {
  if (!Array.isArray(payload.orders) || payload.orders.length > 500) {
    throw new InvalidInput('Некорректная лента');
  }
  const orders = payload.orders.map(parseOrder);
  const feed = new Map(orders.map((order) => [order.order_id, order]));
  if (feed.size !== orders.length) {
    throw new InvalidInput('Повторяющиеся заказы в ленте');
  }
  context.feed = feed;
  return recommendations(context, orders, ts);
}
