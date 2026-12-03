import type {Actor} from '../../domain/request.js';
import {hideDriverOffer, hideDriverOffers, listDriverOffers, listOfferCandidates, resolveOfferByNumber} from '../../orders/driver-offers.js';
import {changeOrder} from '../../orders/mutations.js';
import {RequestError} from '../../domain/request.js';
import {refreshSessions} from '../../server/session.js';
import {pool} from '../../server/database.js';
import {loadOrderDetails, orderDetails} from '../../orders/offer-pricing.js';
import {replayFeed} from '../replay-feed.js';
import {integer} from '../input.js';

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function validOfferId(value: unknown): value is string | undefined {
  return value === undefined ||
    (typeof value === 'string' && uuidPattern.test(value));
}

/** Parses an optional feed number; `null` means the field is malformed. */
function feedNumber(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 1 && value <= 2_147_483_647 ? value : null;
}

/** Returns the highest-scoring offers for the driver's current zone. */
export async function readBuddeeOrders(
  actor: Actor | undefined,
  payload: Record<string, unknown>,
) {
  if (actor?.role !== 'driver') return {status: 'unauthorized'};
  const replay = replayFeed(actor);
  if (replay) return {...(replay.snapshot ?? {orders: []}), status: 'ok', replay: true};
  const zone = String(integer(payload.driver_zone, 'driver_zone', 1));
  const candidates = await listOfferCandidates(pool, actor.id, zone);
  const ranked = await Promise.all(candidates.map(async (order) => ({
    order,
    details: await loadOrderDetails(order),
  })));
  ranked.sort((a, b) =>
    (b.details.profitability?.score ?? -1) -
      (a.details.profitability?.score ?? -1) ||
    (a.order.distanceKm ?? Infinity) - (b.order.distanceKm ?? Infinity) ||
    b.order.createdAt.getTime() - a.order.createdAt.getTime() ||
    a.order.id.localeCompare(b.order.id),
  );

  const detailsById = new Map(ranked.map(({order, details}) => [order.id, details]));
  const orders = await listDriverOffers(
    pool, actor.id, zone, ranked.map(({order}) => order.id),
  );
  return {
    status: 'ok',
    orders: orders.map((order) => ({
      ...order,
      ...((order.offerId ? detailsById.get(order.id) : undefined) ?? orderDetails()),
    })),
  };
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
  let orderId: unknown = payload.order_id;
  const rawOfferId = payload.offer_id;
  const number = feedNumber(payload.feed_number);
  if (number === null || !validOfferId(rawOfferId)) {
    return {status: 'invalid_order'};
  }
  let offerId: string | undefined = rawOfferId;
  if (number !== undefined) {
    const offer = await resolveOfferByNumber(pool, actor.id, number);
    if (!offer) return {status: 'order_unavailable'};
    ({orderId, offerId} = offer);
  }
  try {
    await changeOrder(pool, actor, {
      type: 'order.respond', requestId, orderId,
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
  const number = feedNumber(payload.feed_number);
  if (number === null) return {status: 'invalid_order'};
  if (number !== undefined) {
    const hidden = await hideDriverOffer(pool, actor.id, {feedNumber: number});
    return {status: hidden ? 'ok' : 'order_unavailable'};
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
  const hidden = await hideDriverOffer(pool, actor.id, {orderId, offerId});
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

  const offers: Parameters<typeof hideDriverOffers>[2] = [];
  for (const offer of payload.offers as unknown[]) {
    if (typeof offer === 'object' && offer !== null &&
        'feed_number' in offer) {
      const number = feedNumber(offer.feed_number);
      if (!number) return {status: 'invalid_order'};
      offers.push({feedNumber: number});
      continue;
    }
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
