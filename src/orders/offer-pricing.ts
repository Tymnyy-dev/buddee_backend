import {getHistoricalOrderPrices} from '../pricing/historical-order-prices.js';
import {pool} from '../server/database.js';
import {readReplayRouteDistance} from './analytics.js';
import type {OrderSnapshot} from './types.js';

const pricingConcurrency = 4;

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

type PricedOrder = Parameters<typeof prices>[0] & {
  replayed: boolean;
  measuredDistanceKm?: number | null;
};

async function readPriceDetails(order: PricedOrder) {
  const {routeDistanceKm, ...pricing} = await prices(order);
  const measuredDistance = order.measuredDistanceKm !== undefined
    ? order.measuredDistanceKm
    : order.replayed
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
/** Supplies the pricing fields required by the offer protocol. */
export function orderDetails(
  details?: Awaited<ReturnType<typeof readPriceDetails>>,
) {
  return {
    estimate: null,
    profitability: null,
    tripDistanceKm: null,
    tripDistanceEstimated: false,
    recommendedBidRub: null,
    marketMedianRub: null,
    bidRangeRub: null,
    ...details,
    pricingPending: false,
  };
}

const pendingDetails = new Map<string, Promise<ReturnType<typeof orderDetails>>>();
const pricingQueue: Array<() => Promise<void>> = [];
let activePricingJobs = 0;

function processPricingQueue() {
  while (activePricingJobs < pricingConcurrency && pricingQueue.length) {
    const job = pricingQueue.shift()!;
    activePricingJobs++;
    void job().finally(() => {
      activePricingJobs--;
      processPricingQueue();
    });
  }
}

/** Calculates offer details with shared concurrency and caching. */
export function loadOrderDetails(order: PricedOrder) {
  const key = JSON.stringify([order.id, order.pickup, order.destination, order.status,
    order.createdAt.getTime(), order.offeredPrice, order.replayed, order.measuredDistanceKm]);
  const cached = cachedDetails.get(key);
  if (cached && Date.now() - cached.loadedAt < 60_000) {
    return Promise.resolve(orderDetails(cached.details));
  }
  const pending = pendingDetails.get(key);
  if (pending) return pending;

  const result = new Promise<ReturnType<typeof orderDetails>>((resolve) => {
    pricingQueue.push(async () => {
      try {
        const details = await readPriceDetails(order);
        if (cachedDetails.size >= 4096) {
          cachedDetails.delete(cachedDetails.keys().next().value!);
        }
        cachedDetails.set(key, {details, loadedAt: Date.now()});
        resolve(orderDetails(details));
      } catch (error) {
        console.error('Buddee order details failed:',
          error instanceof Error ? error.name : 'unknown_error');
        resolve(orderDetails(cached?.details));
      } finally {
        pendingDetails.delete(key);
      }
    });
  });
  pendingDetails.set(key, result);
  processPricingQueue();
  return result;
}
