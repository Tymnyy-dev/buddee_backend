import type {Pool} from 'pg';
import {config} from '../pricing/config.js';
import {assessZoneDemand, dayMs} from '../pricing/model.js';
import type {DemandDay} from '../pricing/model.js';
import {readPricingSnapshot} from '../pricing/service.js';
import {isWeekend, readObservations, withHistorySnapshot} from './history.js';

/** Width of a demand observation bin in milliseconds. */
export const demandWindowMs = 30 * 60_000;

function slotOf(start: number) {
  return (start - Math.floor(start / dayMs) * dayMs) / demandWindowMs;
}

function windowInfo(start: number) {
  return {
    starts_at: new Date(start).toISOString(),
    ends_at: new Date(start + demandWindowMs).toISOString(),
  };
}

interface DemandOptions {
  zoneIds?: number[];
  zoneIdsByStart?: ReadonlyMap<number, number[]>;
  nearby?: {zoneId: number; radiusKm: number};
  destinations?: boolean;
  allowQuiet?: boolean;
  cityOnly?: boolean;
  byWeekday?: boolean;
}

function numericZone(zone: string) {
  return /^(0|[1-9]\d*)$/.test(zone) && Number.isSafeInteger(Number(zone));
}

function effectiveCutoff(asOf: number, cutoff: string) {
  return new Date(Math.min(asOf, Date.parse(cutoff))).toISOString();
}

/** Reads assistant demand estimates for the requested window starts. */
export function readAssistantDemand(
  pool: Pool,
  asOf: number,
  starts: number[],
  options: DemandOptions = {},
) {
  return withHistorySnapshot(
    pool,
    async (client) => {
      const snapshot = await readPricingSnapshot(client);
      if (!snapshot) {
        return null;
      }
      const cutoff = effectiveCutoff(asOf, snapshot.cutoff);
      const observations = await readObservations(client, cutoff);
      const slots = [...new Set(starts.map(slotOf))];
      const byZone =
        options.zoneIdsByStart !== undefined ||
        (starts.length === 1 && !options.destinations && !options.cityOnly);
      const {rows} = await client.query<DemandDay>(
        byZone || options.destinations
          ? `
      SELECT day - date '1970-01-01' AS day, zone, slot, created, completed, cancelled, dropoffs
      FROM pricing.recommendation_demand
      WHERE day < date_trunc('day', $1::timestamp)::date AND slot = ANY($2::smallint[])
    `
          : `
      SELECT day - date '1970-01-01' AS day, slot, '' AS zone,
             sum(created)::double precision AS created, 0 AS completed, 0 AS cancelled, 0 AS dropoffs
      FROM pricing.recommendation_demand
      WHERE day < date_trunc('day', $1::timestamp)::date AND slot = ANY($2::smallint[])
      GROUP BY day, slot
    `,
        [cutoff, slots],
      );
      const neighbors = new Map<string, string[]>();
      const nearbyDistances = new Map<number, number>();
      let originMapped = false;
      const origin = options.nearby && String(options.nearby.zoneId);
      // Multiple windows are used for city totals only.
      if (byZone) {
        const {rows: distances} = await client.query<{
          zone_a: string;
          zone_b: string;
          distance_km: number;
        }>(
          `
        SELECT zone_a, zone_b, distance_km FROM pricing.zone_distances
        WHERE zone_a <> zone_b
          AND (distance_km <= $1 OR zone_a = $2 OR zone_b = $2)
      `,
          [config.demandNeighborKm, origin ?? null],
        );
        for (const {zone_a, zone_b, distance_km} of distances) {
          for (const [from, to] of [
            [zone_a, zone_b],
            [zone_b, zone_a],
          ] as const) {
            if (options.nearby && from === origin) {
              originMapped = true;
              if (numericZone(to) && distance_km <= options.nearby.radiusKm) {
                nearbyDistances.set(Number(to), distance_km);
              }
            }
            if (distance_km > config.demandNeighborKm) {
              continue;
            }
            const list = neighbors.get(from) ?? [];
            list.push(to);
            neighbors.set(from, list);
          }
        }
      }

      const cohortOf = (day: number) =>
        options.byWeekday
          ? new Date(day * dayMs).getUTCDay()
          : Number(isWeekend(day));
      const cohorts = Array.from(
        {length: options.byWeekday ? 7 : 2},
        (_, cohort) => {
          const days = observations.days.filter(
            (day) => cohortOf(day) === cohort,
          );
          const daySet = new Set(days);
          const zones = new Set(
            [...observations.zones]
              .filter(([, seen]) => days.some((day) => seen.has(day)))
              .map(([zone]) => zone),
          );
          const bySlot = new Map<number, DemandDay[]>();
          for (const row of rows) {
            if (!daySet.has(row.day)) {
              continue;
            }
            const bucket = bySlot.get(row.slot) ?? [];
            bucket.push(row);
            bySlot.set(row.slot, bucket);
          }
          return {days, zones, bySlot};
        },
      );

      const windows = starts.map((start) => {
        const {days, zones, bySlot} =
          cohorts[cohortOf(Math.floor(start / dayMs))]!;
        const samples = bySlot.get(slotOf(start)) ?? [];
        const cityOrders = samples.reduce((sum, row) => sum + row.created, 0);
        const enough =
          days.length >= config.demandMinimumDays &&
          (options.allowQuiet || cityOrders >= config.demandMinimumOrders);
        const candidates = !byZone
          ? []
          : options.nearby
            ? [...nearbyDistances.keys()].filter((id) => zones.has(String(id)))
            : (options.zoneIdsByStart?.get(start) ??
              options.zoneIds ??
              [...zones].filter(numericZone).map(Number));
        const zoneData = byZone
          ? candidates.map((zoneId) => {
              const zone = String(zoneId);
              const nearby = [...new Set(neighbors.get(zone))].filter((name) =>
                zones.has(name),
              );
              const directCount = samples.reduce(
                (sum, row) => (row.zone === zone ? sum + row.created : sum),
                0,
              );
              const contributingZones =
                directCount < config.demandMinimumOrders
                  ? nearby.length + 1
                  : 1;
              const result = assessZoneDemand(zone, {
                days,
                slots: samples,
                neighbors: nearby,
                knownZone: zones.has(zone),
                cityZoneCount: zones.size,
              });
              const expectedOrders =
                result.created === null
                  ? null
                  : result.created / (days.length * contributingZones);
              return {
                zone_id: zoneId,
                known: observations.zones.has(zone),
                level: result.demandLevel,
                confidence: result.confidence,
                expected_orders: expectedOrders,
                score:
                  result.created === null
                    ? null
                    : (result.created * zones.size) /
                      (cityOrders * contributingZones),
              };
            })
          : [];
        const dropoffs = new Map<number, number>();
        if (options.destinations) {
          for (const row of samples) {
            if (!numericZone(row.zone) || row.dropoffs <= 0) {
              continue;
            }
            const id = Number(row.zone);
            dropoffs.set(id, (dropoffs.get(id) ?? 0) + row.dropoffs);
          }
        }
        const totalDropoffs = [...dropoffs.values()].reduce(
          (sum, count) => sum + count,
          0,
        );
        const destinations =
          days.length >= config.demandMinimumDays &&
          totalDropoffs >= config.demandMinimumOrders
            ? [...dropoffs]
                .sort(([aId, a], [bId, b]) => b - a || aId - bId)
                .slice(0, 5)
                .map(([zoneId, count]) => ({
                  zone_id: zoneId,
                  expected_dropoffs: count / days.length,
                }))
            : [];
        return {
          ...windowInfo(start),
          observation_days: days.length,
          zones: zoneData,
          destinations,
          city_expected_orders: enough ? cityOrders / days.length : null,
          confidence: !enough
            ? 'INSUFFICIENT'
            : days.length < config.highConfidenceDays
              ? 'LOW'
              : 'MEDIUM',
        };
      });
      return {
        source: 'historical_forecast',
        history_cutoff: cutoff,
        revision: snapshot.revision,
        windows,
        nearbyDistances,
        originKnown:
          origin === undefined ||
          observations.zones.has(origin) ||
          originMapped,
      };
    },
    null,
  );
}

type Activity = Pick<
  DemandDay,
  'slot' | 'created' | 'completed' | 'cancelled' | 'dropoffs'
>;

/** Reads the historical activity summary for an area. */
export function readAreaActivity(
  pool: Pool,
  asOf: number,
  zoneId: number,
  date: string,
) {
  return withHistorySnapshot(
    pool,
    async (client) => {
      const snapshot = await readPricingSnapshot(client);
      if (!snapshot) {
        return null;
      }
      const cutoff = effectiveCutoff(asOf, snapshot.cutoff);
      const {
        rows: [coverage],
      } = await client.query<{known: boolean; observed: boolean}>(
        `
      SELECT EXISTS (
        SELECT 1 FROM pricing.recommendation_demand WHERE zone = $1 AND day < $3::date
      ) AS known, EXISTS (
        SELECT 1 FROM pricing.recommendation_demand WHERE day = $2::date AND created > 0
      ) AS observed
    `,
        [String(zoneId), date, cutoff.slice(0, 10)],
      );
      const available =
        coverage!.known && coverage!.observed && date < cutoff.slice(0, 10);
      const {rows} = available
        ? await client.query<Activity>(
            `
      SELECT slot, created, completed, cancelled, dropoffs
      FROM pricing.recommendation_demand WHERE zone = $1 AND day = $2::date
    `,
            [String(zoneId), date],
          )
        : {rows: []};
      const bySlot = new Map(rows.map((row) => [row.slot, row]));
      const slots = available
        ? Array.from(
            {length: 48},
            (_, slot) =>
              bySlot.get(slot) ?? {
                slot,
                created: 0,
                completed: 0,
                cancelled: 0,
                dropoffs: 0,
              },
          )
        : [];
      const totals = rows.reduce(
        (sum, row) => ({
          created: sum.created + row.created,
          completed: sum.completed + row.completed,
          cancelled: sum.cancelled + row.cancelled,
          dropoffs: sum.dropoffs + row.dropoffs,
        }),
        {created: 0, completed: 0, cancelled: 0, dropoffs: 0},
      );
      return {
        status: !coverage!.known
          ? ('unknown_zone' as const)
          : available
            ? ('ok' as const)
            : ('insufficient_data' as const),
        data: {
          source: 'historical_observations',
          history_cutoff: cutoff,
          zone_id: zoneId,
          date,
          totals: available ? totals : null,
          slots,
        },
      };
    },
    null,
  );
}
