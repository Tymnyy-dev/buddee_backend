import type {Pool, PoolClient} from 'pg';
import {assessHistoricalArrivalDemand, readHistoricalRoute} from '../analytics/history.js';
import {dayMs, findMarket} from './model.js';
import type {Order, Trip} from './model.js';
import {calculateOrderProfitability} from './order-profitability.js';
import type {OrderProfitability} from './order-profitability.js';
import {loadTrips, readPricingSnapshot, wallTime} from './service.js';

interface HistoricalOrderPrices {
  routeDistanceKm: number | null;
  profitability: OrderProfitability | null;
  recommendedBidRub: number | null;
  marketMedianRub: number | null;
  bidRangeRub: {p25: number; p75: number} | null;
}

const unavailable: HistoricalOrderPrices = {
  routeDistanceKm: null,
  profitability: null,
  recommendedBidRub: null,
  marketMedianRub: null,
  bidRangeRub: null,
};
const maximumBidRub = 2147483647;
const cache = new Map<string, HistoricalOrderPrices>();

function median(order: Order, history: Trip[], historyDays: number) {
  return findMarket(order, history, historyDays).percentiles?.[2] ?? null;
}

async function price(
  client: PoolClient,
  orderId: string,
  from: string,
  to: string,
  createdAt: Date,
  asOf: number,
  passengerPrice?: number,
): Promise<HistoricalOrderPrices> {
  const route = await readHistoricalRoute(client, from, to, createdAt, wallTime(asOf));
  if (!route?.routeDistanceKm) return unavailable;
  if (!route.routeDurationMinutes) {
    return {...unavailable, routeDistanceKm: route.routeDistanceKm};
  }

  const order: Order = {
    orderId,
    createdAt: createdAt.getTime(),
    originZone: from,
    destinationZone: to,
    routeDistanceKm: route.routeDistanceKm,
    routeDurationMinutes: route.routeDurationMinutes,
    driverZone: null,
    pickupDistanceKm: null,
    pickupDurationMinutes: null,
    passengerPrice: passengerPrice ?? null,
    economics: null,
  };
  const {rows: [observations]} = await client.query<{days: number}>(
    `SELECT count(DISTINCT day)::int AS days FROM pricing.recommendation_demand
      WHERE day < $1::date AND created > 0`,
    [wallTime(Math.floor(asOf / dayMs) * dayMs).slice(0, 10)],
  );
  const trips = await loadTrips(client, order, asOf, true);
  const historyDays = observations?.days ?? 0;
  const accepted = trips.flatMap((trip) =>
    trip.acceptedBidPrice !== null && trip.acceptedBidPrice > 0
      ? [{...trip, price: trip.acceptedBidPrice}]
      : [],
  );
  const percentiles = findMarket(order, accepted, historyDays).percentiles;
  const bid = percentiles?.[2] ?? null;
  let profitability: OrderProfitability | null = null;
  if (percentiles && passengerPrice !== undefined) {
    let hourly = null;
    let demand: Awaited<ReturnType<typeof assessHistoricalArrivalDemand>>['demandLevel'] =
      'UNKNOWN';
    if (route.pickupDurationMinutes !== null &&
        route.pickupDurationMinutes >= 0) {
      const duration = route.routeDurationMinutes + route.pickupDurationMinutes;
      const hourlyTrips = accepted.flatMap((trip) =>
        trip.routeDurationMinutes !== null && trip.routeDurationMinutes > 0 &&
        trip.pickupDurationMinutes !== null && trip.pickupDurationMinutes >= 0
          ? [{...trip, price: trip.price * 60 /
              (trip.routeDurationMinutes + trip.pickupDurationMinutes)}]
          : [],
      );
      const rates = findMarket(order, hourlyTrips, historyDays).percentiles;
      if (rates) hourly = {revenue: passengerPrice * 60 / duration, percentiles: rates};
      const arrival = order.createdAt + duration * 60_000;
      const destination = await assessHistoricalArrivalDemand(
        client, to, arrival, wallTime(asOf),
      );
      demand = destination.demandLevel;
    }
    profitability = calculateOrderProfitability(passengerPrice, percentiles, hourly, demand);
  }
  return {
    routeDistanceKm: route.routeDistanceKm,
    profitability,
    recommendedBidRub: bid !== null && Number.isInteger(bid) &&
      bid > 0 && bid <= maximumBidRub ? bid : null,
    bidRangeRub: percentiles
      ? {p25: percentiles[1], p75: percentiles[3]}
      : null,
    marketMedianRub: median(order, trips.filter((trip) => trip.price > 0), historyDays),
  };
}

/** Calculates historical price estimates against one published database snapshot. */
export async function getHistoricalOrderPrices(
  pool: Pool,
  orderId: string,
  from: string,
  to: string,
  createdAt: Date,
  passengerPrice?: number,
): Promise<HistoricalOrderPrices> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = await readPricingSnapshot(client);
    if (!snapshot) {
      await client.query('COMMIT');
      return unavailable;
    }

    const key = JSON.stringify([snapshot.revision, orderId, from, to, createdAt, passengerPrice]);
    const cached = cache.get(key);
    const result = cached ?? await price(
      client, orderId, from, to, createdAt,
      Math.min(createdAt.getTime(), Date.parse(snapshot.cutoff)),
      passengerPrice,
    );
    await client.query('COMMIT');
    if (!cached) {
      if (cache.size >= 512) cache.delete(cache.keys().next().value!);
      cache.set(key, result);
    }
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
