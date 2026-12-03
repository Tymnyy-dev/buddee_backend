import type {EconomicsSettings} from '../pricing/model.js';
import {parsePricingOrder} from '../pricing/recommendation-input.js';
import {getRecommendation} from '../pricing/runtime.js';
import type {AssistantContext, WireReply} from './context.js';
import type {Order} from './input.js';

function hasTripMeasurements(
  order: Order,
): order is Order & {trip_distance_m: number; trip_duration_s: number} {
  const {trip_distance_m: distance, trip_duration_s: duration} = order;
  return distance !== null && distance > 0 && duration !== null && duration > 0;
}

/** Requests a price only when the order has enough economics data. */
export async function recommendAssistantOrder(
  order: Order,
  context: AssistantContext,
  ts: string,
) {
  if (
    !context.economics ||
    !hasTripMeasurements(order) ||
    (order.pickup_m !== 0 && order.pickup_duration_s === null)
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

async function computeEvaluation(order: Order, context: AssistantContext, ts: string) {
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
  if (!hasTripMeasurements(order)) {
    return {reason: 'Недостаточно данных для оценки'};
  }

  const economics = context.economics;
  // Estimate missing pickup time using the average speed of the trip.
  const pickupDuration =
    order.pickup_duration_s ??
    Math.min(172800, (pickup / order.trip_distance_m) * order.trip_duration_s);
  const result = await priceAssistantOrder(
    {...order, pickup_duration_s: pickupDuration},
    ts,
    economics,
  );
  const {marketPrice, recommendedPrice} = result.pricing;
  const bid =
    !economics && marketPrice !== null
      ? Math.round(marketPrice)
      : recommendedPrice;
  const {operatingCost, totalDurationMinutes} = result.economics;
  if (
    bid === null ||
    !totalDurationMinutes ||
    (economics && operatingCost === null)
  ) {
    return {reason: 'Недостаточно исторических аналогов'};
  }
  if (bid > 2147483647) {
    return {reason: 'Рекомендуемая ставка вне допустимого диапазона'};
  }
  const income =
    bid * (1 - (economics?.commissionRate ?? 0)) -
    (operatingCost ?? 0);
  return {bid, score: (income * 60) / totalDurationMinutes};
}

type Evaluation = Awaited<ReturnType<typeof computeEvaluation>>;
const evaluationTtlMs = 60_000;
const cacheLimit = 4096;
const concurrency = 8;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V) {
  if (!map.has(key) && map.size >= cacheLimit) {
    map.delete(map.keys().next().value!);
  }
  map.set(key, value);
}

/** Evaluates an order, reusing a result while its inputs are unchanged. */
async function evaluate(order: Order, context: AssistantContext, ts: string) {
  const key = JSON.stringify([
    order,
    context.filters,
    context.economics,
    order.created_ts ?? null,
  ]);
  const cached = context.evaluations.get(order.order_id);
  if (cached && cached.key === key && cached.expires > Date.now()) {
    return cached.result as Evaluation;
  }
  const result = await computeEvaluation(order, context, ts);
  setBounded(context.evaluations, order.order_id, {
    key,
    expires: Date.now() + evaluationTtlMs,
    result,
  });
  return result;
}

/** Runs the task for every item with bounded parallelism, keeping order. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
) {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({length: Math.min(limit, items.length)}, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index]!);
      }
    }),
  );
  return results;
}

/** Builds assistant messages for the eligible orders in the feed. */
export async function recommendations(
  context: AssistantContext,
  orders: Iterable<Order>,
  ts: string,
): Promise<WireReply[]> {
  const skipped: {order_id: number; reason: string}[] = [];
  let best: {orderId: number; bid: number; score: number} | undefined;
  const pending = [...orders].filter(
    (order) =>
      !context.decisions.has(order.order_id) &&
      !context.announced.has(order.order_id),
  );
  const results = await mapLimited(pending, concurrency, (order) =>
    evaluate(order, context, ts),
  );
  pending.forEach((order, index) => {
    const result = results[index]!;
    if (result.reason !== undefined) {
      // Повторяем причину пропуска только если она изменилась.
      if (context.reportedSkips.get(order.order_id) !== result.reason) {
        setBounded(context.reportedSkips, order.order_id, result.reason);
        skipped.push({order_id: order.order_id, reason: result.reason});
      }
    } else {
      context.reportedSkips.delete(order.order_id);
      if (!best || result.score > best.score) {
        best = {orderId: order.order_id, bid: result.bid, score: result.score};
      }
    }
  });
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
