import type { Features, assessZoneDemand, findMarket } from '../pricing/model.js'

export interface ZoneDistance {
  zone_a: string
  zone_b: string
  distance_km: number
}

export interface ZoneStats {
  demand_index: number | null
  drivers_count: number | null
  expected_wait_min: number | null
}

export interface RoutePrices {
  avg_passenger_price: number | null
  median_final_price: number | null
  recommended_price: number | null
  premium_price: number | null
  orders_count: number
}

export interface RouteBid {
  price_ratio: number
  pickup_bucket: number
  bids_count: number
  win_probability: number
  completion_probability: number
}

export interface AnalyticsStats {
  zone: ZoneStats | null
  route: RoutePrices | null
  bids: RouteBid[]
  timing: OrderTiming | null
  historyCutoff: string | null
  originDemand: ZoneDemand | null
  destinationDemand: ZoneDemand | null
  marketExample: MarketExample | null
}

export interface TimingEstimate {
  minutes: number | null
  samples: number
  period: 'hour' | 'day'
}

export interface OrderTiming {
  orders_by_hour: number[]
  pickup: TimingEstimate | null
  trip: TimingEstimate | null
}

type Demand = ReturnType<typeof assessZoneDemand>
export interface ZoneDemand {
  level: Demand['demandLevel']
  confidence: Demand['confidence']
  meanOrders: number | null
  observationDays: number
  startMinute: number
  durationMinutes: number
}

export interface MarketExample extends Features {
  status: 'AVAILABLE' | 'INSUFFICIENT_ROUTE' | 'INSUFFICIENT_ANALOGS'
  period: 'hour' | 'day'
  samples: number
  median: number | null
  p25: number | null
  p75: number | null
  matchedTrips: number
  confidence: ReturnType<typeof findMarket>['confidence']
}
