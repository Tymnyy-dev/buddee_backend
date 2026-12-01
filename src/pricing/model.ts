import {algorithmVersion, config} from './config.js';
import type {PricingConfig} from './config.js';

/** Route and pickup measurements used to compare trips. */
export interface Features {
  routeDistanceKm: number | null;
  routeDurationMinutes: number | null;
  pickupDistanceKm: number | null;
  pickupDurationMinutes: number | null;
}

/** Historical trip eligible for comparison in pricing. */
export interface Trip extends Features {
  id: string;
  createdAt: number;
  completedAt: number;
  price: number;
}

/** Driver-specific costs and hourly income goal. */
export interface EconomicsSettings {
  costPerKm: number;
  targetHourlyIncome: number;
  commissionRate: number;
  additionalCosts: number;
  roundingStep: number;
}

/** Pricing request with trip measurements and driver economics. */
export interface Order extends Features {
  orderId: string;
  createdAt: number;
  passengerPrice: number | null;
  destinationZone: string | null;
  originZone: string | null;
  driverZone: string | null;
  economics: EconomicsSettings | null;
}

type Confidence = 'HIGH' | 'MEDIUM' | 'LOW' | 'INSUFFICIENT';
const FEATURE_KEYS = [
  'routeDistanceKm',
  'routeDurationMinutes',
  'pickupDistanceKm',
  'pickupDurationMinutes',
] as const;

/** Number of milliseconds in a UTC day. */
export const dayMs = 86_400_000;
function minuteOfDay(time: number) {
  return (((time % dayMs) + dayMs) % dayMs) / 60_000;
}

/** Measures the shorter distance between two points on a cycle. */
export function cycleDistance(a: number, b: number, period: number) {
  const delta = Math.abs(a - b);
  return Math.min(delta, period - delta);
}

/** Splits a projected arrival window into weighted demand slots. */
export function arrivalSlots(arrival: number, horizonMinutes: number) {
  const slotMs = 30 * 60_000;
  const end = arrival + horizonMinutes * 60_000;
  const slots = new Map<number, number>();
  for (let slot = Math.floor(arrival / slotMs); slot * slotMs < end; slot++) {
    const overlap =
      Math.min(end, (slot + 1) * slotMs) - Math.max(arrival, slot * slotMs);
    slots.set(((slot % 48) + 48) % 48, overlap / slotMs);
  }
  return slots;
}

interface Match {
  price: number;
  weight: number;
  coverage: number;
  date: number;
  id: string;
}

/** Computes price quantiles from cumulative sample weights. */
export function weightedPercentiles(
  matches: {price: number; weight: number}[],
) {
  const sorted = [...matches]
    .filter((match) => match.weight > 0)
    .sort((a, b) => a.price - b.price);
  const total = sorted.reduce((sum, match) => sum + match.weight, 0);
  if (!total) {
    return null;
  }
  return [0.1, 0.25, 0.5, 0.75, 0.9].map((percentile) => {
    let cumulative = 0;
    return sorted.find(
      (match) => (cumulative += match.weight) >= percentile * total,
    )!.price;
  }) as [number, number, number, number, number];
}

/** Finds comparable past trips and summarizes their price distribution. */
export function findMarket(
  order: Order,
  history: readonly Trip[],
  historyDays: number,
  settings = config,
) {
  const levels: Match[][] = settings.levels.map(() => []);
  const weights = [...settings.weights];
  if (historyDays < settings.weekdayMinimumDays) {
    weights[5] = 0;
  }
  const fullWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const orderDay = new Date(order.createdAt).getUTCDay();
  for (const trip of history) {
    if (
      trip.id === order.orderId ||
      trip.completedAt >= order.createdAt ||
      trip.createdAt >= order.createdAt ||
      !order.routeDistanceKm ||
      !trip.routeDistanceKm
    ) {
      continue;
    }
    const time = cycleDistance(
      minuteOfDay(order.createdAt),
      minuteOfDay(trip.createdAt),
      1440,
    );
    const route =
      Math.abs(trip.routeDistanceKm - order.routeDistanceKm) /
      order.routeDistanceKm;
    const pickup =
      trip.pickupDistanceKm === null || order.pickupDistanceKm === null
        ? 0
        : Math.abs(trip.pickupDistanceKm - order.pickupDistanceKm);
    const level = settings.levels.findIndex(
      ([maxTime, maxRoute, maxPickup]) =>
        time <= maxTime! && route <= maxRoute! && pickup <= maxPickup!,
    );
    if (level < 0) {
      continue;
    }
    let strength = weights[4]! + weights[5]!;
    let distanceSquared =
      weights[4]! * (time / 720) ** 2 +
      weights[5]! *
        (cycleDistance(orderDay, new Date(trip.createdAt).getUTCDay(), 7) /
          3) **
          2;
    for (const [i, key] of FEATURE_KEYS.entries()) {
      const current = order[key];
      const historical = trip[key];
      if (current === null || historical === null) {
        continue;
      }
      strength += weights[i]!;
      distanceSquared +=
        weights[i]! *
        (Math.abs(current - historical) / Math.max(current, historical, 1)) **
          2;
    }
    if (!strength) {
      continue;
    }
    levels[level]!.push({
      id: trip.id,
      price: trip.price,
      date: Math.floor(trip.createdAt / dayMs),
      coverage: strength / fullWeight,
      weight: Math.exp(
        -distanceSquared / strength / (2 * settings.bandwidth ** 2),
      ),
    });
  }
  const matches: Match[] = [];
  let searchLevel = 5;
  for (const [index, level] of levels.entries()) {
    matches.push(...level);
    if (matches.length >= settings.targetMatches) {
      searchLevel = index + 1;
      break;
    }
  }
  const nearest = matches
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        b.coverage - a.coverage ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .slice(0, settings.targetMatches);
  const total = nearest.reduce((sum, match) => sum + match.weight, 0);
  const effectiveSampleSize = total
    ? total ** 2 / nearest.reduce((sum, match) => sum + match.weight ** 2, 0)
    : 0;
  const meanSimilarity = nearest.length ? total / nearest.length : null;
  const featureCoverage = nearest.length
    ? nearest.reduce((sum, match) => sum + match.coverage, 0) / nearest.length
    : null;
  const matchedDays = new Set(nearest.map((match) => match.date)).size;
  const percentiles =
    searchLevel === 5 || effectiveSampleSize < settings.minimumEffective
      ? null
      : weightedPercentiles(nearest);
  const relativeSpread = percentiles
    ? (percentiles[4] - percentiles[0]) / percentiles[2]
    : null;
  let confidence: Confidence = 'INSUFFICIENT';
  if (percentiles) {
    confidence = 'LOW';
    if (
      meanSimilarity! >= settings.minimumSimilarity &&
      relativeSpread! <= settings.maximumRelativeSpread &&
      matchedDays >= 2 &&
      searchLevel <= 3 &&
      featureCoverage! >= settings.highConfidenceCoverage
    ) {
      confidence =
        matchedDays >= settings.highConfidenceDays &&
        searchLevel <= 2 &&
        featureCoverage! >= 1 - 1e-9
          ? 'HIGH'
          : 'MEDIUM';
    }
  }
  return {
    percentiles,
    matchedTrips: nearest.length,
    searchLevel,
    historyDays,
    matchedDays,
    effectiveSampleSize,
    meanSimilarity,
    featureCoverage,
    relativeSpread,
    confidence,
  };
}

/** Estimates costs and the minimum price needed to meet the income goal. */
export function calculateEconomics(order: Order) {
  const totalDistanceKm =
    order.routeDistanceKm === null || order.pickupDistanceKm === null
      ? null
      : order.routeDistanceKm + order.pickupDistanceKm;
  const totalDurationMinutes =
    order.routeDurationMinutes === null || order.pickupDurationMinutes === null
      ? null
      : order.routeDurationMinutes + order.pickupDurationMinutes;
  const settings = order.economics;
  const operatingCost =
    settings && totalDistanceKm !== null
      ? totalDistanceKm * settings.costPerKm + settings.additionalCosts
      : null;
  const breakEvenPrice =
    settings && operatingCost !== null
      ? operatingCost / (1 - settings.commissionRate)
      : null;
  const hours =
    totalDurationMinutes === null ? null : totalDurationMinutes / 60;
  const minimumTargetPrice =
    settings && operatingCost !== null && hours
      ? (operatingCost + settings.targetHourlyIncome * hours) /
        (1 - settings.commissionRate)
      : null;
  const netIncome =
    settings && operatingCost !== null && order.passengerPrice !== null
      ? order.passengerPrice * (1 - settings.commissionRate) - operatingCost
      : null;
  const netHourlyIncome =
    netIncome !== null && hours ? netIncome / hours : null;
  const confidence: Confidence =
    minimumTargetPrice === null
      ? breakEvenPrice === null
        ? 'INSUFFICIENT'
        : 'LOW'
      : 'HIGH';
  return {
    routeDistanceKm: order.routeDistanceKm,
    pickupDistanceKm: order.pickupDistanceKm,
    totalDistanceKm,
    totalDurationMinutes,
    operatingCost,
    netIncome,
    netHourlyIncome,
    targetHourlyIncome: settings?.targetHourlyIncome ?? null,
    breakEvenPrice,
    minimumTargetPrice,
    confidence,
    approximate: confidence !== 'HIGH',
  };
}

type DemandLevel =
  | 'VERY_LOW'
  | 'LOW'
  | 'NORMAL'
  | 'HIGH'
  | 'VERY_HIGH'
  | 'UNKNOWN';

/** Observed order counts for a zone and daily demand slot. */
export interface DemandDay {
  day: number;
  zone: string;
  slot: number;
  created: number;
  completed: number;
  cancelled: number;
  dropoffs: number;
}

/** Historical observations used for estimating destination demand. */
export interface DemandHistory {
  days: number[];
  slots: DemandDay[];
  neighbors: string[];
  knownZone: boolean;
  cityZoneCount: number;
}

/** Projects demand in the order's destination near its arrival time. */
export function assessDestination(
  order: Order,
  history: DemandHistory,
  settings = config,
) {
  const zone =
    order.routeDurationMinutes === null || order.pickupDurationMinutes === null
      ? null
      : order.destinationZone;
  return assessZoneDemand(zone, history, settings);
}

/** Compares observed demand for a zone against its historical baseline. */
export function assessZoneDemand(
  zone: string | null,
  history: DemandHistory,
  settings = config,
) {
  const unknown = {
    demandLevel: 'UNKNOWN' as DemandLevel,
    priceAdjustment: 0,
    adjustmentMethod: 'NONE' as const,
    confidence: 'INSUFFICIENT' as Confidence,
    observationDays: history.days.length,
    meanOrders: null,
    orderStdDev: null,
    created: null,
    completed: null,
    cancelled: null,
    dropoffs: null,
  };
  if (
    !history.knownZone ||
    zone === null ||
    history.days.length < settings.demandMinimumDays
  ) {
    return unknown;
  }
  const direct = history.slots.filter((row) => row.zone === zone);
  const count = (rows: DemandDay[]) =>
    rows.reduce((sum, row) => sum + row.created, 0);
  const nearby = count(direct) < settings.demandMinimumOrders;
  const zones = nearby
    ? new Set([zone, ...history.neighbors])
    : new Set([zone]);
  const local = history.slots.filter((row) => zones.has(row.zone));
  const created = count(local);
  const localMean = created / history.days.length / zones.size;
  const cityOrders = count(history.slots);
  if (!history.cityZoneCount || cityOrders < settings.demandMinimumOrders) {
    return unknown;
  }
  const cityMean = cityOrders / history.days.length / history.cityZoneCount;
  const index = settings.demandRatios.findIndex(
    (threshold) => localMean / cityMean < threshold,
  );
  const tier = index === -1 ? 4 : index;
  const demandLevels = [
    'VERY_LOW',
    'LOW',
    'NORMAL',
    'HIGH',
    'VERY_HIGH',
  ] as const;
  const priceAdjustment = settings.demandAdjustments[tier]!;
  const daily = new Map<number, number>();
  for (const row of local) {
    daily.set(row.day, (daily.get(row.day) ?? 0) + row.created);
  }
  const meanOrders = created / history.days.length;
  const orderStdDev = Math.sqrt(
    history.days.reduce(
      (sum, day) => sum + ((daily.get(day) ?? 0) - meanOrders) ** 2,
      0,
    ) / history.days.length,
  );
  return {
    demandLevel: demandLevels[tier]!,
    priceAdjustment,
    adjustmentMethod: priceAdjustment
      ? ('HEURISTIC' as const)
      : ('NONE' as const),
    confidence: (nearby || history.days.length < settings.highConfidenceDays
      ? 'LOW'
      : 'MEDIUM') as Confidence,
    observationDays: history.days.length,
    meanOrders,
    orderStdDev,
    created,
    completed: local.reduce((sum, row) => sum + row.completed, 0),
    cancelled: local.reduce((sum, row) => sum + row.cancelled, 0),
    dropoffs: local.reduce((sum, row) => sum + row.dropoffs, 0),
  };
}

/**
 * Combines market prices, driver costs, and destination demand into an offer.
 */
export function recommend(
  order: Order,
  history: readonly Trip[],
  historyDays: number,
  demand: DemandHistory,
  settings: PricingConfig = config,
) {
  const market = findMarket(order, history, historyDays, settings);
  const economics = calculateEconomics(order);
  const destination = assessDestination(order, demand, settings);
  const {minimumTargetPrice: minimum, breakEvenPrice} = economics;
  const price = order.passengerPrice;
  const round = (value: number | undefined) =>
    minimum === null || value === undefined
      ? null
      : (() => {
          const step = order.economics?.roundingStep ?? settings.roundingStep;
          return (
            Math.max(
              Math.ceil(minimum / step),
              Math.round((value + destination.priceAdjustment) / step),
            ) * step
          );
        })();
  const distribution = market.percentiles;
  const recommendedPrice = round(distribution?.[2]);
  const marketPrice = distribution?.[2] ?? null;
  const pricePosition =
    recommendedPrice === null || !distribution
      ? 'UNKNOWN'
      : recommendedPrice < distribution[1]
        ? 'BELOW_P25'
        : recommendedPrice <= distribution[2]
          ? 'COMPETITIVE'
          : recommendedPrice <= distribution[3]
            ? 'ABOVE_MEDIAN'
            : 'ABOVE_P75';
  const status =
    price === null || breakEvenPrice === null
      ? 'UNKNOWN'
      : price < breakEvenPrice
        ? 'UNPROFITABLE'
        : minimum === null
          ? 'UNKNOWN'
          : price < minimum
            ? 'LOW_PROFIT'
            : recommendedPrice === null
              ? 'UNKNOWN'
              : price >= recommendedPrice * settings.veryProfitableRatio
                ? 'VERY_PROFITABLE'
                : price >= recommendedPrice
                  ? 'PROFITABLE'
                  : 'ACCEPTABLE';
  const confidence: Confidence =
    recommendedPrice === null
      ? 'INSUFFICIENT'
      : destination.confidence === 'INSUFFICIENT' ||
          destination.adjustmentMethod === 'HEURISTIC'
        ? 'LOW'
        : market.confidence;
  return {
    orderId: order.orderId,
    pricing: {
      passengerPrice: price,
      marketPrice,
      breakEvenPrice,
      minimumTargetPrice: minimum,
      recommendedPrice,
      competitivePrice: round(distribution?.[1]),
      balancedPrice: recommendedPrice,
      premiumPrice: round(distribution?.[3]),
      priceDifference:
        price === null || recommendedPrice === null
          ? null
          : recommendedPrice - price,
    },
    economics,
    destination,
    competition: {
      pricePosition,
      interceptionRisk: 'UNKNOWN',
      targetAboveMarket:
        minimum === null || !distribution
          ? null
          : minimum > distribution[4] * settings.targetAboveMarketRatio,
    },
    analytics: {...market, confidence, marketConfidence: market.confidence},
    status,
    algorithmVersion,
    configVersion: settings.version,
  };
}
