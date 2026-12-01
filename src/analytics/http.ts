import type {ServerResponse} from 'node:http';
import {isRecord} from '../server/auth.js';
import {pool} from '../server/database.js';
import {readHistory} from './history.js';
import type {
  AnalyticsStats,
  OrderTiming,
  TimingEstimate,
  ZoneDistance,
} from './types.js';

function json(response: ServerResponse, status: number, body: unknown) {
  response
    .writeHead(status, {'Content-Type': 'application/json; charset=utf-8'})
    .end(JSON.stringify(body));
}

function validZone(zone: string | null): zone is string {
  return (
    zone !== null &&
    zone.trim().length > 0 &&
    zone.length <= 32 &&
    !zone.includes('\0')
  );
}

interface TimingRow {
  hour_slot: number | null;
  orders_count: number;
  pickup_samples: number;
  pickup_min: number | null;
  trip_samples: number;
  trip_min: number | null;
}

const MINIMUM_TIMING_SAMPLES = 5;

async function readTiming(
  from: string,
  to: string | null,
  day: number,
  hour: number,
): Promise<OrderTiming | null> {
  try {
    const {rows} = await pool.query<TimingRow>(
      `
      SELECT hour_slot, orders_count, pickup_samples, pickup_min, trip_samples, trip_min
      FROM pricing.timing_stats
      WHERE from_zone = $1 AND day_type = $3
        AND (to_zone = $2 OR (to_zone IS NULL AND $2 IS NULL))
    `,
      [from, to, day],
    );
    const orders_by_hour = Array<number>(24).fill(0);
    for (const row of rows) {
      if (row.hour_slot !== null) {
        orders_by_hour[row.hour_slot] = row.orders_count;
      }
    }
    const hourly = rows.find((row) => row.hour_slot === hour);
    const daily = rows.find((row) => row.hour_slot === null);

    function estimate(metric: 'pickup' | 'trip'): TimingEstimate {
      const samplesKey = `${metric}_samples` as const;
      const minutesKey = `${metric}_min` as const;
      if (hourly && hourly[samplesKey] >= MINIMUM_TIMING_SAMPLES) {
        return {
          minutes: hourly[minutesKey],
          samples: hourly[samplesKey],
          period: 'hour',
        };
      }
      const samples = daily?.[samplesKey] ?? 0;
      return {
        minutes:
          daily && samples >= MINIMUM_TIMING_SAMPLES ? daily[minutesKey] : null,
        samples,
        period: 'day',
      };
    }

    return {
      orders_by_hour,
      pickup: to ? estimate('pickup') : null,
      trip: to ? estimate('trip') : null,
    };
  } catch (error) {
    if (!isRecord(error) || error.code !== '42P01') {
      throw error;
    }
    return null;
  }
}

async function serveStats(params: URLSearchParams, response: ServerResponse) {
  const day = params.get('dayType');
  const time = params.get('time');
  const from = params.get('from');
  const to = params.get('to');
  if (
    (day !== 'weekday' && day !== 'weekend') ||
    time === null ||
    !/^(?:[01]\d|2[0-3]):(?:00|15|30|45)$/.test(time) ||
    !validZone(from) ||
    (to !== null && !validZone(to))
  ) {
    json(response, 400, {code: 'invalid_analytics_parameters'});
    return;
  }

  const hour = Number(time.slice(0, 2));
  const slot = hour * 4 + Number(time.slice(3)) / 15;
  const dayType = Number(day === 'weekend');
  const [stats, timing, history] = await Promise.all([
    readLegacyStats(from, to, dayType, hour, slot),
    readTiming(from, to, dayType, hour),
    readHistory(pool, from, to, day, slot * 15),
  ]);
  json(response, 200, {...stats, timing, ...history});
}

async function readLegacyStats(
  from: string,
  to: string | null,
  dayType: number,
  hour: number,
  slot: number,
) {
  try {
    const {
      rows: [stats],
    } = await pool.query<Pick<AnalyticsStats, 'zone' | 'route' | 'bids'>>(
      `
      WITH selected_route AS (
        SELECT id, avg_passenger_price, median_final_price, NULL::integer AS recommended_price, NULL::integer AS premium_price, orders_count
        FROM pricing.route_pricing
        WHERE from_zone = $1 AND to_zone = $2 AND day_type = $3 AND hour_slot = $4
      )
      SELECT
        (SELECT row_to_json(z) FROM (
          SELECT demand_index, drivers_count, expected_wait_min
          FROM pricing.zone_time_stats WHERE zone = $1 AND day_type = $3 AND time_slot = $5
        ) z) AS zone,
        (SELECT to_jsonb(r) - 'id' FROM selected_route r) AS route,
        COALESCE((SELECT json_agg(b ORDER BY price_ratio, pickup_bucket) FROM (
          SELECT price_ratio, pickup_bucket, bids_count, win_probability, completion_probability
          FROM pricing.route_bid_probability WHERE route_pricing_id = (SELECT id FROM selected_route)
        ) b), '[]'::json) AS bids
    `,
      [from, to, dayType, hour, slot],
    );
    return stats!;
  } catch (error) {
    if (!isRecord(error) || error.code !== '42P01') {
      throw error;
    }
    return {zone: null, route: null, bids: []};
  }
}

/**
 * Serves zone demand, route pricing, and timing analytics for the dashboard.
 */
export async function serveAnalytics(url: URL, response: ServerResponse) {
  try {
    if (url.pathname === '/api/analytics/zones') {
      const {rows} = await pool.query<ZoneDistance>(`
        SELECT zone_a, zone_b, distance_km FROM pricing.zone_distances ORDER BY zone_a, zone_b
      `);
      json(response, 200, {distances: rows});
      return;
    }
    await serveStats(url.searchParams, response);
  } catch (error) {
    if (!isRecord(error) || error.code !== '42P01') {
      throw error;
    }
    json(response, 503, {code: 'analytics_unavailable'});
  }
}
