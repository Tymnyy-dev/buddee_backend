import {isRecord} from '../server/auth.js';
import {loadOrderDetails, orderDetails} from './offer-pricing.js';

async function priceCard(card: unknown) {
  if (!isRecord(card)) return card;
  const km = card.tripDistanceKm;
  const measuredDistanceKm = typeof km === 'number' && Number.isFinite(km) && km >= 0
    ? km : null;
  const timestamp = 'created_ts' in card
    ? typeof card.created_ts === 'string' ? card.created_ts + 'Z' : ''
    : typeof card.createdAt === 'string' ? card.createdAt : '';
  const createdAt = new Date(timestamp);
  if (typeof card.id !== 'string' || typeof card.pickup !== 'string' ||
      typeof card.destination !== 'string' || typeof card.offeredPrice !== 'number' ||
      !Number.isInteger(card.offeredPrice) || card.offeredPrice < 1 ||
      !Number.isFinite(createdAt.getTime())) {
    return {...card, ...orderDetails(), tripDistanceKm: measuredDistanceKm};
  }
  return {
    ...card,
    ...await loadOrderDetails({
      id: card.id, pickup: card.pickup, destination: card.destination,
      offeredPrice: card.offeredPrice, status: 'open', createdAt, replayed: true,
      measuredDistanceKm,
    }),
  };
}

/** Attaches calculated details to every card while preserving the recorded order. */
export async function priceReplaySnapshot(snapshot: Record<string, unknown>) {
  if (!Array.isArray(snapshot.orders)) return snapshot;
  return {...snapshot, orders: await Promise.all(snapshot.orders.map(priceCard))};
}

/** Attaches pricing to a feed event, leaving other event variants intact. */
export async function priceReplayEvent(event: Record<string, unknown>) {
  if (event.type !== 'feed_snapshot' || !isRecord(event.data)) return event;
  return {...event, data: await priceReplaySnapshot(event.data)};
}
