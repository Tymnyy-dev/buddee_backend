import { readFile } from 'node:fs/promises'
import pg from 'pg'

const sourceUrl = process.env.PRICING_SOURCE_DATABASE_URL
const targetUrl = process.env.DATABASE_URL
if (!sourceUrl || !targetUrl) throw new Error('Set PRICING_SOURCE_DATABASE_URL and DATABASE_URL')

const source = new pg.Client({ connectionString: sourceUrl, connectionTimeoutMillis: 5000 })
const target = new pg.Client({ connectionString: targetUrl, connectionTimeoutMillis: 5000 })
const sql = file => readFile(new URL(file, import.meta.url), 'utf8')

try {
  await target.connect()
  await source.connect()
  const { rows: [{ name: targetName }] } = await target.query('SELECT current_database() AS name')
  const { rows: [{ name: sourceName }] } = await source.query('SELECT current_database() AS name')
  if (targetName !== 'buddee' || sourceName !== 'buddee_sim') {
    throw new Error('DATABASE_URL must point to buddee and PRICING_SOURCE_DATABASE_URL to buddee_sim')
  }

  await target.query('BEGIN')
  await target.query('SELECT pg_advisory_xact_lock(40932, 1)')
  await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
  await source.query(await sql('zone-distances.sql'))
  await source.query(await sql('aggregate.sql'))

  await target.query(await sql('schema.sql'))
  await target.query(`
    CREATE TEMP TABLE zone_distances ON COMMIT DROP AS SELECT * FROM pricing.zone_distances WITH NO DATA;
    CREATE TEMP TABLE route_stats ON COMMIT DROP AS SELECT * FROM pricing.route_pricing WITH NO DATA;
    CREATE TEMP TABLE zone_stats ON COMMIT DROP AS SELECT * FROM pricing.zone_time_stats WITH NO DATA;
    CREATE TEMP TABLE timing_stats ON COMMIT DROP AS SELECT * FROM pricing.timing_stats WITH NO DATA;
    CREATE TEMP TABLE probability_stats (
      from_zone text, to_zone text, day_type smallint, hour_slot smallint, price_ratio numeric,
      pickup_bucket integer, bids_count integer, wins_count integer, completions_count integer
    ) ON COMMIT DROP;
  `)

  for (const table of ['route_stats', 'probability_stats', 'zone_stats', 'zone_distances', 'timing_stats']) {
    const { rows: [{ payload }] } = await source.query(`SELECT json_agg(t)::text AS payload FROM ${table} t`)
    if (payload === null && table === 'timing_stats') throw new Error('No training orders with an origin zone found')
    await target.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1)`, [payload ?? '[]'])
  }

  await source.query('ROLLBACK')
  await target.query(await sql('publish.sql'))
  const { rows: [counts] } = await target.query(`
    SELECT (SELECT count(*) FROM pricing.route_pricing) AS route_pricing,
           (SELECT count(*) FROM pricing.route_bid_probability) AS route_bid_probability,
           (SELECT count(*) FROM pricing.zone_time_stats) AS zone_time_stats,
           (SELECT count(*) FROM pricing.zone_distances) AS zone_distances,
           (SELECT count(*) FROM pricing.timing_stats) AS timing_stats
  `)
  await target.query('COMMIT')
  console.log(counts)
} finally {
  await Promise.all([source.end(), target.end()])
}
