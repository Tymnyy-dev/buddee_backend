import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

const sourceUrl = process.env.PRICING_SOURCE_DATABASE_URL
const targetUrl = process.env.DATABASE_URL
if (!sourceUrl || !targetUrl) throw new Error('Set PRICING_SOURCE_DATABASE_URL and DATABASE_URL')
const source = new pg.Client({ connectionString: sourceUrl, connectionTimeoutMillis: 5000 })
const target = new pg.Client({ connectionString: targetUrl, connectionTimeoutMillis: 5000 })
const sql = file => readFile(new URL(file, import.meta.url), 'utf8')
const cutoff = '2025-12-15'

try {
  await Promise.all([source.connect(), target.connect()])
  const sourceDb = await source.query('SELECT current_database() name')
  const targetDb = await target.query('SELECT current_database() name')
  if (sourceDb.rows[0].name !== 'buddee_sim' || targetDb.rows[0].name !== 'buddee') {
    throw new Error('Expected source database buddee_sim and target database buddee')
  }
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await target.query('BEGIN')
  await target.query('SELECT pg_advisory_xact_lock(40932, 1)')
  await target.query(await sql('recommendation-schema.sql'))
  await target.query('DELETE FROM pricing.trip_features')
  await source.query(`DECLARE history_cursor NO SCROLL CURSOR FOR
    SELECT row_to_json(t)::text AS payload FROM (${await sql('import-history.sql')}) t`)
  const quality = { read: 0, imported: 0, usablePrices: 0, rejected: 0, reasons: {} }
  while (true) {
    const { rows } = await source.query('FETCH FORWARD 4000 FROM history_cursor')
    if (!rows.length) break
    const eligible = []
    for (const { payload } of rows) {
      const { eligible: accepted, ...row } = JSON.parse(payload)
      quality.read++
      for (const reason of row.exclusions) quality.reasons[reason] = (quality.reasons[reason] ?? 0) + 1
      if (!accepted) {
        quality.rejected++
        continue
      }
      quality.imported++
      if (row.final_price !== null && row.route_km !== null) quality.usablePrices++
      eligible.push(row)
    }
    await target.query(`
      INSERT INTO pricing.trip_features
      SELECT * FROM json_populate_recordset(NULL::pricing.trip_features, $1)
    `, [JSON.stringify(eligible)])
  }
  if (!quality.imported) throw new Error('No historical orders before cutoff. Previous snapshot retained.')
  await target.query(`
    DELETE FROM pricing.recommendation_demand;
    INSERT INTO pricing.recommendation_demand
    SELECT ts::date, zone, (extract(hour FROM ts) * 2 + floor(extract(minute FROM ts) / 30))::smallint,
           count(*) FILTER (WHERE kind = 'created'), count(*) FILTER (WHERE kind = 'completed'),
           count(*) FILTER (WHERE kind = 'cancelled'), count(*) FILTER (WHERE kind = 'dropoff')
    FROM pricing.trip_features
    CROSS JOIN LATERAL (VALUES
      (created_at, origin_zone, 'created'), (completed_at, origin_zone, 'completed'),
      (cancelled_at, origin_zone, 'cancelled'), (completed_at, destination_zone, 'dropoff')
    ) AS events(ts, zone, kind)
    WHERE ts IS NOT NULL AND zone IS NOT NULL
    GROUP BY 1, 2, 3;
    ANALYZE pricing.trip_features;
    ANALYZE pricing.recommendation_demand
  `)
  const { rows: [zoneTable] } = await source.query("SELECT to_regclass('buddee.zone_distances') AS name")
  const { rows: distances } = zoneTable.name ? await source.query(`
    SELECT least(trim(zone_a) COLLATE "C", trim(zone_b) COLLATE "C") AS zone_a,
           greatest(trim(zone_a) COLLATE "C", trim(zone_b) COLLATE "C") AS zone_b,
           min(distance_km) AS distance_km
    FROM buddee.zone_distances
    WHERE distance_km >= 0 AND distance_km < 'Infinity'
      AND length(trim(zone_a)) BETWEEN 1 AND 32 AND length(trim(zone_b)) BETWEEN 1 AND 32
      AND (trim(zone_a) <> trim(zone_b) OR distance_km = 0)
    GROUP BY 1, 2
  `) : { rows: [] }
  await target.query(`
    INSERT INTO pricing.zone_distances
    SELECT * FROM json_populate_recordset(NULL::pricing.zone_distances, $1)
    ON CONFLICT (zone_a, zone_b) DO UPDATE SET distance_km = excluded.distance_km
  `, [JSON.stringify(distances)])
  await target.query(`
    INSERT INTO pricing.history_import (revision, cutoff, quality) VALUES ($1, $2, $3)
    ON CONFLICT (singleton) DO UPDATE SET revision = excluded.revision, cutoff = excluded.cutoff,
      quality = excluded.quality, imported_at = now()
  `, [randomUUID(), cutoff, quality])
  await source.query('ROLLBACK')
  await target.query('COMMIT')
  console.log(JSON.stringify({ cutoff, ...quality }, null, 2))
} finally {
  await Promise.all([source.end(), target.end()])
}
