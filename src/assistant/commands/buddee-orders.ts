import type {Actor} from '../../domain/request.js';
import {readReplayRouteDistance} from '../../orders/analytics.js';
import {hideDriverOffer, listDriverOffers} from '../../orders/driver-offers.js';
import {changeOrder} from '../../orders/mutations.js';
import {RequestError} from '../../domain/request.js';
import type {OrderSnapshot} from '../../orders/types.js';
import {refreshSessions} from '../../server/session.js';
import {getHistoricalOrderPrices} from '../../pricing/historical-order-prices.js';
import type {OrderProfitability} from '../../pricing/order-profitability.js';
import {pool} from '../../server/database.js';
import {integer} from '../input.js';

const pricingConcurrency = 4;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function validOfferId(value: unknown): value is string | undefined {
  return value === undefined ||
    (typeof value === 'string' && uuidPattern.test(value));
}

function addressZone(address: string): string | undefined {
  return /^Зона ([1-9]\d{0,15})$/u.exec(address)?.[1];
}

async function prices(
  order: Pick<OrderSnapshot, 'id' | 'pickup' | 'destination' | 'status' | 'createdAt' | 'offeredPrice'>,
) {
  if (order.status === 'open') {
    const from = addressZone(order.pickup);
    const to = addressZone(order.destination);
    if (from && to) {
      try {
        return await getHistoricalOrderPrices(
          pool, order.id, from, to, order.createdAt, order.offeredPrice,
        );
      } catch (error) {
        console.error('Buddee historical pricing failed:',
          error instanceof Error ? error.name : 'unknown_error');
      }
    }
  }
  return {recommendedBidRub: null, marketMedianRub: null, bidRangeRub: null, routeDistanceKm: null, profitability: null};
}

/** Returns visible orders with prices estimated from published history. */
export async function readBuddeeOrders(
  actor: Actor | undefined,
  payload: Record<string, unknown>,
) {
  if (actor?.role !== 'driver') return {status: 'unauthorized'};
  const zone = integer(payload.driver_zone, 'driver_zone', 1);
  const candidatePrices = new Map<string, Awaited<ReturnType<typeof prices>>>();
  const orders = await listDriverOffers(pool, actor.id, String(zone), async (candidate) => {
    const pricing = await prices({...candidate, status: 'open'});
    candidatePrices.set(candidate.id, pricing);
    return pricing.profitability?.score ?? null;
  });
  const feed = orders.map(({id, pickup, destination, offeredPrice, finalPrice, status, distanceKm, offerId, respondedPrice, assignedToDriver, bidResult, createdAt, replayed, recommended}) => ({
    id, pickup, destination, offeredPrice, finalPrice, status,
    distanceKm, offerId, respondedPrice, assignedToDriver, bidResult, createdAt, replayed, recommended,
    estimate: null,
    profitability: null as OrderProfitability | null,
    tripDistanceKm: null as number | null,
    tripDistanceEstimated: false,
    recommendedBidRub: null as number | null,
    marketMedianRub: null as number | null,
    bidRangeRub: null as {p25: number; p75: number} | null,
  }));

  let next = 0;
  async function priceOrders() {
    while (next < orders.length) {
      const index = next++;
      const order = orders[index]!;
      if (order.respondedPrice !== null) continue;
      const {routeDistanceKm, ...pricing} = candidatePrices.get(order.id) ?? await prices(order);
      const measuredDistance = order.replayed
        ? await readReplayRouteDistance({...order, passengerPrice: order.offeredPrice})
        : null;
      Object.assign(feed[index]!, pricing, {
        tripDistanceKm: measuredDistance ?? routeDistanceKm,
        tripDistanceEstimated: measuredDistance === null && routeDistanceKm !== null,
      });
    }
  }
  await Promise.all(
    Array.from({length: Math.min(pricingConcurrency, orders.length)}, priceOrders),
  );
  return {status: 'ok', orders: feed};
}

/** Registers the final driver price for an active offer. */
export async function acceptBuddeeOffer(
  actor: Actor | undefined,
  payload: Record<string, unknown>,
  requestId: string,
) {
  if (actor?.role !== 'driver' || actor.historical) {
    return {status: 'unauthorized'};
  }
  const offerId = payload.offer_id;
  if (!validOfferId(offerId)) return {status: 'invalid_order'};
  try {
    await changeOrder(pool, actor, {
      type: 'order.respond', requestId, orderId: payload.order_id,
      decision: Object.hasOwn(payload, 'price') ? 'counter' : 'accept',
      price: payload.price,
    }, true, offerId);
    refreshSessions();
    return {status: 'ok'};
  } catch (error) {
    if (error instanceof RequestError) return {status: error.code};
    throw error;
  }
}

/** Removes an order from this driver's offers across shifts. */
export async function hideBuddeeOffer(
  actor: Actor | undefined,
  payload: Record<string, unknown>,
) {
  if (actor?.role !== 'driver' || actor.historical) {
    return {status: 'unauthorized'};
  }
  const orderId = payload.order_id;
  const offerId = payload.offer_id;
  if (
    typeof orderId !== 'string' ||
    !uuidPattern.test(orderId) ||
    !validOfferId(offerId)
  ) {
    return {status: 'invalid_order'};
  }
  const hidden = await hideDriverOffer(pool, actor.id, orderId, offerId);
  return {status: hidden ? 'ok' : 'order_unavailable'};
}
