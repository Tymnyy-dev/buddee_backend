import type {assessZoneDemand, findMarket} from './model.js';

type Percentiles = NonNullable<ReturnType<typeof findMarket>['percentiles']>;
type DemandLevel = ReturnType<typeof assessZoneDemand>['demandLevel'];

const demandPoints: Record<DemandLevel, number | null> = {
  VERY_LOW: 0,
  LOW: 25,
  NORMAL: 50,
  HIGH: 75,
  VERY_HIGH: 100,
  UNKNOWN: null,
};

/** Relative assessment of the passenger's price using historical factors. */
export interface OrderProfitability {
  score: number;
  partial: boolean;
  price: number;
  hourlyRevenue: number | null;
  destinationDemand: number | null;
}

function scorePercentile(value: number, [, low, mid, high]: Percentiles) {
  if (low === high) return value === low ? 50 : value < low ? 0 : 100;

  const points = [
    {value: low, score: low === mid ? 37.5 : 25},
    ...(mid !== low && mid !== high ? [{value: mid, score: 50}] : []),
    {value: high, score: high === mid ? 62.5 : 75},
  ];
  const upperIndex = points.findIndex((point) => value <= point.value);
  const index = upperIndex === -1
    ? points.length - 1
    : Math.max(upperIndex, 1);
  const a = points[index - 1]!;
  const b = points[index]!;
  const score = a.score + (value - a.value) * (b.score - a.score) /
    (b.value - a.value);
  return Math.max(0, Math.min(100, score));
}

/** Scores the offer, renormalizing the weights of available factors. */
export function calculateOrderProfitability(
  passengerPrice: number,
  prices: Percentiles,
  hourly: {revenue: number; percentiles: Percentiles} | null,
  demand: DemandLevel,
): OrderProfitability {
  const price = scorePercentile(passengerPrice, prices);
  const hourlyRevenue = hourly
    ? scorePercentile(hourly.revenue, hourly.percentiles)
    : null;
  const destinationDemand = demandPoints[demand];

  let sum = price * 45;
  let weight = 45;
  if (hourlyRevenue !== null) {
    sum += hourlyRevenue * 30;
    weight += 30;
  }
  if (destinationDemand !== null) {
    sum += destinationDemand * 25;
    weight += 25;
  }
  return {
    score: Math.round(sum / weight),
    partial: weight < 100,
    price: Math.round(price),
    hourlyRevenue: hourlyRevenue === null ? null : Math.round(hourlyRevenue),
    destinationDemand,
  };
}
