import type {Features, assessZoneDemand, findMarket} from '../pricing/model.js';

/** Reference distance between two zone identifiers. */
export interface ZoneDistance {
  zone_a: string;
  zone_b: string;
  distance_km: number;
}

/** Demand, driver availability, and expected wait in a zone. */
export interface ZoneStats {
  demand_index: number | null;
  drivers_count: number | null;
  expected_wait_min: number | null;
}

/** Historical price summary for an origin and destination. */
export interface RoutePrices {
  avg_passenger_price: number | null;
  median_final_price: number | null;
  recommended_price: number | null;
  premium_price: number | null;
  orders_count: number;
}

/** Bid data sampled for a route. */
export interface RouteBid {
  price_ratio: number;
  pickup_bucket: number;
  bids_count: number;
  win_probability: number;
  completion_probability: number;
}

/** Dashboard analytics response, including history and timing estimates. */
export interface AnalyticsStats {
  zone: ZoneStats | null;
  route: RoutePrices | null;
  bids: RouteBid[];
  timing: OrderTiming | null;
  historyCutoff: string | null;
  originDemand: ZoneDemand | null;
  destinationDemand: ZoneDemand | null;
  marketExample: MarketExample | null;
}

/** Historical duration estimates and their sample counts. */
export interface TimingEstimate {
  minutes: number | null;
  samples: number;
  period: 'hour' | 'day';
}

/** Estimates for stages of the order lifecycle. */
export interface OrderTiming {
  orders_by_hour: number[];
  pickup: TimingEstimate | null;
  trip: TimingEstimate | null;
}

type Demand = ReturnType<typeof assessZoneDemand>;

/** Demand summary for a zone and time window. */
export interface ZoneDemand {
  level: Demand['demandLevel'];
  confidence: Demand['confidence'];
  meanOrders: number | null;
  observationDays: number;
  startMinute: number;
  durationMinutes: number;
}

/** Comparable-trip price summary for a zone pair and period. */
export interface MarketExample extends Features {
  status: 'AVAILABLE' | 'INSUFFICIENT_ROUTE' | 'INSUFFICIENT_ANALOGS';
  period: 'hour' | 'day';
  samples: number;
  median: number | null;
  p25: number | null;
  p75: number | null;
  matchedTrips: number;
  confidence: ReturnType<typeof findMarket>['confidence'];
}
