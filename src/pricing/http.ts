import type {ServerResponse} from 'node:http';
import {isRecord} from '../server/auth.js';
import {pool} from '../server/database.js';

/** Возвращает исторический срез за час симуляции и до четырёх 15-минутных интервалов для выбранной зоны. */
export async function servePricing(
  params: URLSearchParams,
  response: ServerResponse,
) {
  const at = params.get('at') ?? '';
  const from = params.get('from');
  const to = params.get('to');
  const zone = params.get('zone');
  const time = new Date(at);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at) ||
    !Number.isFinite(time.getTime()) ||
    time.toISOString() !== at ||
    [from, to, zone].some(
      (value) => value !== null && (value.length > 32 || value.includes('\0')),
    )
  ) {
    response.writeHead(400).end();
    return;
  }
  // Дата симулятора хранится в UTC, чтобы сохранить исходные часы независимо от часового пояса.
  const dayType = Number([0, 6].includes(time.getUTCDay()));
  const hour = time.getUTCHours();
  try {
    const {
      rows: [stats],
    } = await pool.query(
      `
      WITH routes AS (
        SELECT id::text, from_zone, to_zone, NULL::integer AS recommended_price, NULL::integer AS premium_price,
               avg_passenger_price, median_final_price, orders_count
        FROM pricing.route_pricing WHERE day_type = $1 AND hour_slot = $2
      ), zones AS (
        SELECT zone, time_slot, demand_index, drivers_count, expected_wait_min
        FROM pricing.zone_time_stats
        WHERE day_type = $1 AND time_slot BETWEEN $2::integer * 4 AND $2::integer * 4 + 3
      ), selected_route AS (
        SELECT * FROM routes WHERE from_zone = $3 AND to_zone = $4
      )
      SELECT
        (SELECT json_agg(r ORDER BY from_zone, to_zone) FROM
          (SELECT from_zone, to_zone FROM routes) r) AS routes,
        (SELECT row_to_json(r) FROM selected_route r) AS route,
        (SELECT json_agg(b ORDER BY price_ratio, pickup_bucket) FROM (
          SELECT price_ratio, pickup_bucket, bids_count, win_probability, completion_probability
          FROM pricing.route_bid_probability
          WHERE route_pricing_id = (SELECT id::bigint FROM selected_route)
        ) b) AS bids,
        (SELECT json_agg(DISTINCT zone ORDER BY zone) FROM zones) AS zones,
        (SELECT json_agg(z ORDER BY time_slot) FROM zones z WHERE zone = $5) AS "zoneSlots"
    `,
      [dayType, hour, from, to, zone],
    );
    response
      .writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})
      .end(JSON.stringify(stats));
  } catch (error) {
    if (!isRecord(error) || error.code !== '42P01') {
      throw error;
    }
    response.writeHead(503).end();
  }
}
