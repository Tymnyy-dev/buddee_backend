import type {Pool, PoolClient} from 'pg';
import {config} from './config.js';
import {arrivalSlots, dayMs, recommend} from './model.js';
import type {DemandDay, DemandHistory, Order, Trip} from './model.js';

interface Snapshot {
  revision: string;
  cutoff: string;
}

/** Creates a recommendation service for the supplied database pool. */
export function createPricingService(pool: Pool) {
  const cache = new Map<string, ReturnType<typeof recommend>>();
  let revision: string | null = null;
  return async function getRecommendation(order: Order, audit = false) {
    const client = await pool.connect();
    let output: ReturnType<typeof recommend>;
    let snapshot: Snapshot | undefined;
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      snapshot = await readPricingSnapshot(client);
      if (revision !== (snapshot?.revision ?? null)) {
        cache.clear();
        revision = snapshot?.revision ?? null;
      }
      const key = JSON.stringify([snapshot?.revision, order]);
      const cached = cache.get(key);
      if (cached) {
        output = cached;
      } else {
        const asOf = Math.min(
          order.createdAt,
          snapshot ? Date.parse(snapshot.cutoff) : order.createdAt,
        );
        const demand = snapshot
          ? await loadDemand(client, order, asOf)
          : {
              days: [],
              slots: [],
              neighbors: [],
              knownZone: false,
              cityZoneCount: 0,
            };
        const history = snapshot ? await loadTrips(client, order, asOf) : [];
        output = recommend(order, history, demand.days.length, demand);
        if (cache.size >= 512) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) {
            cache.delete(oldest);
          }
        }
        cache.set(key, output);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    if (audit) {
      await pool.query(
        `
        INSERT INTO pricing.recommendation_log (algorithm_version, config_version, history_revision, history_cutoff, status)
        VALUES ($1, $2, $3, $4::timestamp, $5)
      `,
        [
          output.algorithmVersion,
          output.configVersion,
          snapshot?.revision ?? null,
          snapshot?.cutoff ?? null,
          output.status,
        ],
      );
    }
    return {
      ...output,
      historyRevision: snapshot?.revision ?? null,
      historyCutoff: snapshot?.cutoff ?? null,
    };
  };
}

/** Reads the active historical pricing revision and cutoff. */
export async function readPricingSnapshot(client: PoolClient) {
  const {rows} = await client.query<Snapshot>(`
    SELECT revision, to_char(cutoff, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') cutoff FROM pricing.history_import
  `);
  return rows[0];
}

/** Formats an epoch time for the historical timestamp columns. */
export function wallTime(time: number) {
  return new Date(time).toISOString().slice(0, -1);
}

/** Loads comparable historical trips within the applicable cutoff. */
export async function loadTrips(
  client: PoolClient,
  order: Order,
  asOf: number,
  includeAcceptedBids = false,
) {
  if (order.routeDistanceKm === null) {
    return [];
  }
  const range = config.levels.at(-1)![1]!;
  const {rows} = await client.query<Trip & {acceptedBidPrice: number | null}>(
    `
    SELECT id, extract(epoch FROM created_at)::float8 * 1000 AS "createdAt",
           extract(epoch FROM completed_at)::float8 * 1000 AS "completedAt",
           COALESCE(final_price, 0) AS price,
           accepted_bid_price AS "acceptedBidPrice", route_km AS "routeDistanceKm", route_min AS "routeDurationMinutes",
           pickup_km AS "pickupDistanceKm", pickup_min AS "pickupDurationMinutes"
    FROM pricing.trip_features
    WHERE ${includeAcceptedBids
      ? '(final_price > 0 OR accepted_bid_price > 0) AND completed_at IS NOT NULL'
      : 'final_price IS NOT NULL'}
      AND completed_at < $1 AND created_at < $1 AND id <> $2
      AND route_km BETWEEN $3 AND $4
  `,
    [
      wallTime(asOf),
      order.orderId,
      order.routeDistanceKm * (1 - range) - 1e-9,
      order.routeDistanceKm * (1 + range) + 1e-9,
    ],
  );
  return rows;
}

async function loadDemand(
  client: PoolClient,
  order: Order,
  asOf: number,
): Promise<DemandHistory> {
  const beforeDay = wallTime(Math.floor(asOf / dayMs) * dayMs).split('T')[0];
  const {rows: dates} = await client.query<{day: number}>(
    `
    SELECT DISTINCT (day - date '1970-01-01') AS day
    FROM pricing.recommendation_demand WHERE day < $1 AND created > 0
  `,
    [beforeDay],
  );
  const days = dates.map((row) => row.day);
  if (
    order.destinationZone === null ||
    order.routeDurationMinutes === null ||
    order.pickupDurationMinutes === null ||
    days.length < config.demandMinimumDays
  ) {
    return {days, slots: [], neighbors: [], knownZone: false, cityZoneCount: 0};
  }
  const arrival =
    order.createdAt +
    (order.routeDurationMinutes + order.pickupDurationMinutes) * 60_000;
  const weights = arrivalSlots(arrival, config.demandHorizonMinutes);
  const {rows: slots} = await client.query<DemandDay>(
    `
    SELECT day - date '1970-01-01' AS day, zone, slot, created, completed, cancelled, dropoffs
    FROM pricing.recommendation_demand
    WHERE slot = ANY($1::smallint[]) AND day - date '1970-01-01' = ANY($2::integer[])
  `,
    [[...weights.keys()], days],
  );
  const {rows: zones} = await client.query<{zone: string}>(
    `
    SELECT DISTINCT zone FROM pricing.recommendation_demand WHERE day < $1 AND created > 0
  `,
    [beforeDay],
  );
  const observedZones = new Set(zones.map((row) => row.zone));
  if (!observedZones.has(order.destinationZone)) {
    return {
      days,
      slots: [],
      neighbors: [],
      knownZone: false,
      cityZoneCount: observedZones.size,
    };
  }
  const {rows} = await client.query<{zone: string}>(
    `
    SELECT CASE WHEN zone_a = $1 THEN zone_b ELSE zone_a END AS zone
    FROM pricing.zone_distances
    WHERE (zone_a = $1 OR zone_b = $1) AND zone_a <> zone_b AND distance_km <= $2
  `,
    [order.destinationZone, config.demandNeighborKm],
  );
  return {
    days,
    knownZone: true,
    cityZoneCount: observedZones.size,
    slots: slots.map((row) => {
      const weight = weights.get(row.slot)!;
      return {
        ...row,
        created: row.created * weight,
        completed: row.completed * weight,
        cancelled: row.cancelled * weight,
        dropoffs: row.dropoffs * weight,
      };
    }),
    neighbors: rows
      .map((row) => row.zone)
      .filter((zone) => observedZones.has(zone)),
  };
}
