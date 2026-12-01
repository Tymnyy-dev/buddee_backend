import type {Actor} from '../../domain/request.js';
import {readReplayRouteDistance} from '../../orders/analytics.js';
import {hideDriverOffer, hideDriverOffers, listDriverOffers} from '../../orders/driver-offers.js';
import {changeOrder} from '../../orders/mutations.js';
import {RequestError} from '../../domain/request.js';
import type {OrderSnapshot} from '../../orders/types.js';
import {refreshSessions} from '../../server/session.js';
import {getHistoricalOrderPrices} from '../../pricing/historical-order-prices.js';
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

type PricedOrder = Parameters<typeof prices>[0] & {replayed: boolean};

async function readPriceDetails(order: PricedOrder) {
  const {routeDistanceKm, ...pricing} = await prices(order);
  const measuredDistance = order.replayed
    ? await readReplayRouteDistance({...order, passengerPrice: order.offeredPrice})
    : null;
  return {
    ...pricing,
    tripDistanceKm: measuredDistance ?? routeDistanceKm,
    tripDistanceEstimated: measuredDistance === null && routeDistanceKm !== null,
  };
}

const cachedDetails = new Map<string, {
  details: Awaited<ReturnType<typeof readPriceDetails>>;
  loadedAt: number;
}>();
const pricingQueue = new Map<string, PricedOrder>();
const pricingInFlight = new Set<string>();

function processPricingQueue() {
  while (pricingQueue.size && pricingInFlight.size < pricingConcurrency) {
    const [id, order] = pricingQueue.entries().next().value!;
    pricingQueue.delete(id);
    pricingInFlight.add(id);
    void readPriceDetails(order).then((details) => {
      if (cachedDetails.size >= 4096) cachedDetails.delete(cachedDetails.keys().next().value!);
      cachedDetails.set(id, {details, loadedAt: Date.now()});
    }).catch((error: unknown) => {
      console.error('Buddee order details failed:',
        error instanceof Error ? error.name : 'unknown_error');
    }).finally(() => {
      pricingInFlight.delete(id);
      processPricingQueue();
    });
  }
}

/** Returns the whole current radius without waiting for historical pricing. */
export async function readBuddeeOrders(
  actor: Actor | undefined,
  payload: Record<string, unknown>,
) {
  if (actor?.role !== 'driver') return {status: 'unauthorized'};
  const zone = integer(payload.driver_zone, 'driver_zone', 1);
  const orders = await listDriverOffers(pool, actor.id, String(zone));
  const now = Date.now();
  const feed = orders.map((order) => {
    const {offerId, id} = order;
    const cached = offerId ? cachedDetails.get(id) : undefined;
    if (offerId && (!cached || now - cached.loadedAt >= 60_000) &&
        !pricingInFlight.has(id) && !pricingQueue.has(id)) {
      pricingQueue.set(id, order);
    }
    return {
      ...order,
      estimate: null,
      profitability: null,
      tripDistanceKm: null,
      tripDistanceEstimated: false,
      recommendedBidRub: null,
      marketMedianRub: null,
      bidRangeRub: null,
      ...cached?.details,
      pricingPending: offerId !== null && !cached,
    };
  });
  processPricingQueue();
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

/** Hides a batch of offers whose browser-side timers expired. */
export async function hideBuddeeOffers(
  actor: Actor | undefined,
  payload: Record<string, unknown>,
) {
  if (actor?.role !== 'driver' || actor.historical) {
    return {status: 'unauthorized'};
  }
  if (!Array.isArray(payload.offers) || !payload.offers.length ||
      payload.offers.length > 1000) {
    return {status: 'invalid_order'};
  }

  const offers = [];
  for (const offer of payload.offers as unknown[]) {
    if (typeof offer !== 'object' || offer === null ||
        !('order_id' in offer) || typeof offer.order_id !== 'string' ||
        !uuidPattern.test(offer.order_id) ||
        !('offer_id' in offer) || typeof offer.offer_id !== 'string' ||
        !uuidPattern.test(offer.offer_id)) {
      return {status: 'invalid_order'};
    }
    offers.push({orderId: offer.order_id, offerId: offer.offer_id});
  }
  await hideDriverOffers(pool, actor.id, offers);
  return {status: 'ok'};
}
