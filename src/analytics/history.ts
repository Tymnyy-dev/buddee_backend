import type {Pool, PoolClient} from 'pg';
import {config} from '../pricing/config.js';
import {assessZoneDemand, dayMs, findMarket} from '../pricing/model.js';
import type {DemandDay, Features, Order} from '../pricing/model.js';
import {loadTrips, readPricingSnapshot} from '../pricing/service.js';
import type {AnalyticsStats, MarketExample, ZoneDemand} from './types.js';

type HistoryStats = Pick<
  AnalyticsStats,
  'historyCutoff' | 'originDemand' | 'destinationDemand' | 'marketExample'
>;

/** Fallback when a pricing history snapshot is unavailable. */
export const emptyHistory: HistoryStats = {
  historyCutoff: null,
  originDemand: null,
  destinationDemand: null,
  marketExample: null,
};

type DayType = 'weekday' | 'weekend';
const MINUTE_MS = 60_000;
const MIN_ROUTE_SAMPLES = 5;

/** Tests an epoch-day number against the UTC calendar. */
export function isWeekend(day: number) {
  const weekday = new Date(day * dayMs).getUTCDay();
  return weekday === 0 || weekday === 6;
}

/** Weights half-hour bins by their overlap, including across midnight. */
export function demandSlots(startMinute: number, durationMinutes: number) {
  const end = startMinute + durationMinutes;
  const slots: {dayOffset: number; slot: number; weight: number}[] = [];
  for (let index = Math.floor(startMinute / 30); index * 30 < end; index++) {
    const overlap =
      Math.min(end, (index + 1) * 30) - Math.max(startMinute, index * 30);
    slots.push({
      dayOffset: Math.floor(index / 48),
      slot: index % 48,
      weight: overlap / 30,
    });
  }
  return slots;
}

interface TypicalFeatures extends Features {
  period: 'hour' | 'day';
  samples: number;
}

async function typicalRoute(
  client: PoolClient,
  from: string,
  to: string,
  day: DayType,
  hour: number,
  cutoff: string,
) {
  const {
    rows: [result],
  } = await client.query<TypicalFeatures>(
    `
    WITH measured AS (
      SELECT route_km, route_min, pickup_km, pickup_min, extract(hour FROM created_at) = $4 AS is_hour
      FROM pricing.trip_features
      WHERE origin_zone = $1 AND destination_zone = $2
        AND (extract(isodow FROM created_at) IN (6, 7)) = $3
        AND created_at < $5::timestamp AND completed_at < $5::timestamp
        AND route_km IS NOT NULL AND route_min IS NOT NULL
    ), resolution AS (
      SELECT count(*) FILTER (WHERE is_hour) >= $6 AS use_hour FROM measured
    )
    SELECT CASE WHEN use_hour THEN 'hour' ELSE 'day' END AS period, count(route_km)::int AS samples,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY route_km) AS "routeDistanceKm",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY route_min) AS "routeDurationMinutes",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY pickup_km)
        FILTER (WHERE pickup_count >= $6) AS "pickupDistanceKm",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY pickup_min)
        FILTER (WHERE duration_count >= $6) AS "pickupDurationMinutes"
    FROM resolution LEFT JOIN LATERAL (
      SELECT *, count(pickup_km) OVER () AS pickup_count, count(pickup_min) OVER () AS duration_count
      FROM measured WHERE NOT use_hour OR is_hour
    ) selected ON true
    GROUP BY use_hour
  `,
    [from, to, day === 'weekend', hour, cutoff, MIN_ROUTE_SAMPLES],
  );
  return result!;
}

/** Reads representative trip distance and duration for a known route. */
export async function readHistoricalRoute(
  client: PoolClient,
  from: string,
  to: string,
  createdAt: Date,
  cutoff: string,
) {
  const weekend = isWeekend(Math.floor(createdAt.getTime() / dayMs));
  const route = await typicalRoute(
    client, from, to, weekend ? 'weekend' : 'weekday',
    createdAt.getUTCHours(), cutoff,
  );
  if (route.samples < MIN_ROUTE_SAMPLES) return null;
  return route;
}

interface Observations {
  days: number[];
  zones: Map<string, Set<number>>;
}

/** Reads observed days before the effective snapshot cutoff. */
export async function readObservations(
  client: PoolClient,
  cutoff: string,
): Promise<Observations> {
  const {rows} = await client.query<{zone: string; day: number}>(
    `
    SELECT zone, day - date '1970-01-01' AS day
    FROM pricing.recommendation_demand
    WHERE day < date_trunc('day', $1::timestamp)::date AND created > 0
    GROUP BY zone, day
  `,
    [cutoff],
  );
  const days = new Set<number>();
  const zones = new Map<string, Set<number>>();
  for (const row of rows) {
    days.add(row.day);
    const observed = zones.get(row.zone) ?? new Set<number>();
    observed.add(row.day);
    zones.set(row.zone, observed);
  }
  return {days: [...days], zones};
}

async function assessDemandWindow(
  client: PoolClient,
  zone: string,
  dayType: DayType,
  startMinute: number,
  durationMinutes: number,
  observations: Observations,
) {
  const periods = demandSlots(startMinute, durationMinutes);
  const existing = new Set(observations.days);
  const days = observations.days.filter(
    (day) =>
      isWeekend(day) === (dayType === 'weekend') &&
      periods.every((period) => existing.has(day + period.dayOffset)),
  );
  const actualDays = new Set(
    days.flatMap((day) => periods.map((period) => day + period.dayOffset)),
  );
  const knownZones = new Set(
    [...observations.zones]
      .filter(([, observed]) =>
        [...actualDays].some((day) => observed.has(day)),
      )
      .map(([name]) => name),
  );
  const {rows} = knownZones.has(zone)
    ? await client.query<DemandDay>(
        `
    SELECT day - date '1970-01-01' AS day, zone, slot, created, completed, cancelled, dropoffs
    FROM pricing.recommendation_demand
    WHERE day - date '1970-01-01' = ANY($1::int[]) AND slot = ANY($2::smallint[])
  `,
        [[...actualDays], [...new Set(periods.map((period) => period.slot))]],
      )
    : {rows: []};
  const aligned = periods.flatMap(({dayOffset, slot, weight}) =>
    rows
      .filter((row) => row.slot === slot && days.includes(row.day - dayOffset))
      .map((row) => ({
        ...row,
        day: row.day - dayOffset,
        created: row.created * weight,
        completed: row.completed * weight,
        cancelled: row.cancelled * weight,
        dropoffs: row.dropoffs * weight,
      })),
  );
  const {rows: neighbors} = knownZones.has(zone)
    ? await client.query<{zone: string}>(
        `
    SELECT CASE WHEN zone_a = $1 THEN zone_b ELSE zone_a END AS zone
    FROM pricing.zone_distances
    WHERE (zone_a = $1 OR zone_b = $1) AND zone_a <> zone_b AND distance_km <= $2
  `,
        [zone, config.demandNeighborKm],
      )
    : {rows: []};
  return assessZoneDemand(zone, {
    days,
    slots: aligned,
    knownZone: knownZones.has(zone),
    cityZoneCount: knownZones.size,
    neighbors: neighbors
      .map((row) => row.zone)
      .filter((name) => knownZones.has(name)),
  });
}

/** Scores the first 30 minutes after arrival using only as-of observations. */
export async function assessHistoricalArrivalDemand(
  client: PoolClient,
  zone: string,
  arrivalAt: number,
  cutoff: string,
) {
  const arrivalDay = Math.floor(arrivalAt / dayMs);
  const minute = (arrivalAt - arrivalDay * dayMs) / MINUTE_MS;
  const observations = await readObservations(client, cutoff);
  return assessDemandWindow(
    client, zone, isWeekend(arrivalDay) ? 'weekend' : 'weekday',
    minute, 30, observations,
  );
}

async function demand(
  client: PoolClient,
  zone: string,
  dayType: DayType,
  startMinute: number,
  durationMinutes: number,
  observations: Observations,
): Promise<ZoneDemand> {
  const result = await assessDemandWindow(
    client,
    zone,
    dayType,
    startMinute,
    durationMinutes,
    observations,
  );
  return {
    level: result.demandLevel,
    confidence: result.confidence,
    observationDays: result.observationDays,
    meanOrders: result.meanOrders,
    startMinute,
    durationMinutes,
  };
}

async function buildHistory(
  client: PoolClient,
  from: string,
  to: string | null,
  dayType: DayType,
  minute: number,
): Promise<HistoryStats> {
  const snapshot = await readPricingSnapshot(client);
  if (!snapshot) {
    return emptyHistory;
  }
  const cutoff = Date.parse(snapshot.cutoff);
  const observations = await readObservations(client, snapshot.cutoff);
  const originDemand = await demand(
    client,
    from,
    dayType,
    Math.floor(minute / 30) * 30,
    30,
    observations,
  );
  const output: HistoryStats = {
    ...emptyHistory,
    historyCutoff: snapshot.cutoff,
    originDemand,
  };
  if (to === null) {
    return output;
  }

  const typical = await typicalRoute(
    client,
    from,
    to,
    dayType,
    Math.floor(minute / 60),
    snapshot.cutoff,
  );
  const example: MarketExample = {
    ...typical,
    status: 'INSUFFICIENT_ROUTE',
    median: null,
    p25: null,
    p75: null,
    matchedTrips: 0,
    confidence: 'INSUFFICIENT',
  };
  output.marketExample = example;
  if (typical.samples < MIN_ROUTE_SAMPLES) {
    example.routeDistanceKm =
      example.routeDurationMinutes =
      example.pickupDistanceKm =
      example.pickupDurationMinutes =
        null;
    return output;
  }

  // Use a representative date at or after the cutoff for the requested weekday/weekend class.
  let modelDay = Math.ceil(cutoff / dayMs);
  while (isWeekend(modelDay) !== (dayType === 'weekend')) {
    modelDay++;
  }
  const order: Order = {
    ...typical,
    orderId: 'analytics-example',
    createdAt: modelDay * dayMs + minute * MINUTE_MS,
    passengerPrice: null,
    destinationZone: to,
    originZone: from,
    driverZone: null,
    economics: null,
  };
  const trips = await loadTrips(client, order, cutoff);
  const market = findMarket(order, trips, observations.days.length);
  const [, p25, median, p75] = market.percentiles ?? [];
  Object.assign(example, {
    status: median === undefined ? 'INSUFFICIENT_ANALOGS' : 'AVAILABLE',
    median: median ?? null,
    p25: p25 ?? null,
    p75: p75 ?? null,
    matchedTrips: market.matchedTrips,
    confidence: market.confidence,
  });
  if (
    typical.routeDurationMinutes !== null &&
    typical.pickupDurationMinutes !== null
  ) {
    const arrival =
      minute + typical.routeDurationMinutes + typical.pickupDurationMinutes;
    output.destinationDemand = await demand(
      client,
      to,
      dayType,
      arrival,
      config.demandHorizonMinutes,
      observations,
    );
  }
  return output;
}

/** Runs a read against a single consistent pricing revision. */
export async function withHistorySnapshot<T>(
  pool: Pool,
  read: (client: PoolClient) => Promise<T>,
  missing: T,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await read(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as {code?: string}).code === '42P01') {
      return missing;
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Combines origin demand and optional route statistics for a dashboard query.
 */
export function readHistory(
  pool: Pool,
  from: string,
  to: string | null,
  dayType: DayType,
  minute: number,
) {
  return withHistorySnapshot(
    pool,
    (client) => buildHistory(client, from, to, dayType, minute),
    emptyHistory,
  );
}

/** Estimates demand around an order's projected arrival. */
export function readOrderArrivalDemand(
  pool: Pool,
  from: string,
  to: string,
  createdAt: Date,
  routeDurationMinutes: number,
) {
  return withHistorySnapshot(
    pool,
    async (client) => {
      const snapshot = await readPricingSnapshot(client);
      if (!snapshot) {
        return null;
      }

      const created = createdAt.getTime();
      const asOf = new Date(
        Math.min(created, Date.parse(snapshot.cutoff)),
      ).toISOString();
      const day = Math.floor(created / dayMs);
      const weekend = isWeekend(day);
      const {
        rows: [pickup],
      } = await client.query<{minutes: number | null}>(
        `
      SELECT CASE WHEN count(*) FILTER (WHERE is_hour) >= $6
        THEN percentile_cont(0.5) WITHIN GROUP (ORDER BY pickup_min) FILTER (WHERE is_hour)
        WHEN count(*) >= $6 THEN percentile_cont(0.5) WITHIN GROUP (ORDER BY pickup_min)
        END AS minutes
      FROM (
        SELECT pickup_min, extract(hour FROM created_at) = $4 AS is_hour
        FROM pricing.trip_features
        WHERE origin_zone = $1 AND destination_zone = $2
          AND (extract(isodow FROM created_at) IN (6, 7)) = $3
          AND created_at < $5::timestamp AND completed_at < $5::timestamp
          AND pickup_min >= 0
      ) measured
    `,
        [from, to, weekend, createdAt.getUTCHours(), asOf, MIN_ROUTE_SAMPLES],
      );
      const estimatedPickupDurationMinutes = pickup?.minutes ?? null;
      if (estimatedPickupDurationMinutes === null) {
        return null;
      }

      const start =
        created +
        (routeDurationMinutes + estimatedPickupDurationMinutes) * MINUTE_MS;
      const destination = await assessDemandWindow(
        client,
        to,
        weekend ? 'weekend' : 'weekday',
        (start - day * dayMs) / MINUTE_MS,
        config.demandHorizonMinutes,
        await readObservations(client, asOf),
      );
      if (destination.demandLevel === 'UNKNOWN') {
        return null;
      }

      return {
        destination,
        historyCutoff: snapshot.cutoff,
        arrivalDemandWindow: {
          startAt: new Date(start).toISOString(),
          endAt: new Date(
            start + config.demandHorizonMinutes * MINUTE_MS,
          ).toISOString(),
          estimatedPickupDurationMinutes,
        },
      };
    },
    null,
  );
}
