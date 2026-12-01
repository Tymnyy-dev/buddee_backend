import type {EconomicsSettings} from '../pricing/model.js';
import {parsePricingOrder} from '../pricing/recommendation-input.js';
import {getRecommendation} from '../pricing/runtime.js';
import type {AssistantContext, WireReply} from './context.js';
import type {Order} from './input.js';

/** Requests a price only when the order has enough economics data. */
export async function recommendAssistantOrder(
  order: Order,
  context: AssistantContext,
  ts: string,
) {
  const {
    pickup_m: pickup,
    trip_distance_m: distance,
    trip_duration_s: duration,
  } = order;
  if (
    !context.economics ||
    distance === null ||
    distance <= 0 ||
    duration === null ||
    duration <= 0 ||
    (pickup !== 0 && order.pickup_duration_s === null)
  ) {
    return null;
  }

  return priceAssistantOrder(order, ts, context.economics);
}

/** Applies the shared pricing service to a Drivee order. */
export async function priceAssistantOrder(
  order: Order,
  ts: string,
  economics: EconomicsSettings | null,
) {
  return getRecommendation(toPricingOrder(order, ts, economics));
}

/** Converts a Drivee order into the pricing service's input model. */
export function toPricingOrder(
  order: Order,
  ts: string,
  economics: EconomicsSettings | null,
) {
  const {
    passenger_price: price,
    pickup_m: pickup,
    trip_distance_m: distance,
    trip_duration_s: duration,
  } = order;
  return parsePricingOrder({
    orderId: String(order.order_id),
    createdAt: new Date(
      Date.parse((order.created_ts ?? ts).replace(' ', 'T') + 'Z'),
    ).toISOString(),
    routeDistanceKm: distance ? distance / 1000 : null,
    routeDurationMinutes: duration ? duration / 60 : null,
    pickupDistanceKm: pickup / 1000,
    pickupDurationMinutes:
      order.pickup_duration_s === null ? null : order.pickup_duration_s / 60,
    passengerPrice: price || null,
    destinationZone: order.to_zone?.toString(),
    economics,
  });
}

async function evaluate(order: Order, context: AssistantContext, ts: string) {
  const {min_price, max_pickup_m, excluded_zones} = context.filters;
  const {passenger_price: price, pickup_m: pickup} = order;
  if (min_price !== null && (price === null || price < min_price)) {
    return {reason: 'Цена ниже порога или неизвестна'};
  }
  if (max_pickup_m !== null && pickup > max_pickup_m) {
    return {reason: 'Подача превышает лимит'};
  }
  if (order.to_zone !== null && excluded_zones.includes(order.to_zone)) {
    return {reason: 'Зона назначения исключена'};
  }
  const result = await recommendAssistantOrder(order, context, ts);
  if (!result || !context.economics) {
    return {reason: 'Недостаточно данных для оценки'};
  }

  const bid = result.pricing.recommendedPrice;
  const {operatingCost, totalDurationMinutes} = result.economics;
  if (bid === null || operatingCost === null || !totalDurationMinutes) {
    return {reason: 'Недостаточно исторических аналогов'};
  }
  if (bid > 2147483647) {
    return {reason: 'Рекомендуемая ставка вне допустимого диапазона'};
  }
  return {
    bid,
    score:
      ((bid * (1 - context.economics.commissionRate) - operatingCost) * 60) /
      totalDurationMinutes,
  };
}

/** Builds assistant messages for the eligible orders in the feed. */
export async function recommendations(
  context: AssistantContext,
  orders: Iterable<Order>,
  ts: string,
): Promise<WireReply[]> {
  const skipped: {order_id: number; reason: string}[] = [];
  let best: {orderId: number; bid: number; score: number} | undefined;
  for (const order of orders) {
    if (
      context.decisions.has(order.order_id) ||
      context.announced.has(order.order_id)
    ) {
      continue;
    }
    const result = await evaluate(order, context, ts);
    if (result.reason !== undefined) {
      skipped.push({order_id: order.order_id, reason: result.reason});
    } else if (!best || result.score > best.score) {
      best = {orderId: order.order_id, bid: result.bid, score: result.score};
    }
  }
  const replies = skipped.length ? [context.skipped(skipped)] : [];
  if (best) {
    if (context.announced.size >= 4096) {
      const oldest = context.announced.values().next().value;
      if (oldest !== undefined) {
        context.announced.delete(oldest);
      }
    }
    context.announced.add(best.orderId);
    context.lastRecommended = best.orderId;
    replies.push(
      context.message(
        `Заказ ${best.orderId}, рекомендуемая ставка ${best.bid} ₽.`,
        best.orderId,
        best.bid,
        'recommend',
      ),
    );
  }
  return replies;
}
