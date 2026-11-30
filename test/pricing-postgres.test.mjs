import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import pg from 'pg'
import { createPricingService } from '../dist/pricing/service.js'
import { parsePricingOrder } from '../dist/pricing/recommendation-input.js'

const databaseUrl = process.env.PRICING_TEST_DATABASE_URL
const query = await readFile(new URL('../src/pricing/import-history.sql', import.meta.url), 'utf8')

test('PostgreSQL import handles duplicates, cancellations, anomalies and cutoff', { skip: !databaseUrl }, async t => {
  const client = new pg.Client({ connectionString: databaseUrl })
  await client.connect()
  t.after(() => client.end())
  await client.query(`
    BEGIN;
    CREATE TEMP TABLE orders (
      row_id integer, order_id bigint, created_ts timestamp, from_zone text, to_zone text,
      trip_distance_m integer, trip_duration_s integer, passenger_price integer, status text,
      final_price integer, cancel_ts timestamp
    );
    CREATE TEMP TABLE bids (
      row_id integer, order_id bigint, bid_ts timestamp, accept_ts timestamp, done_ts timestamp,
      outcome text, pickup_m integer, pickup_s integer, bid_price integer
    );
    INSERT INTO orders VALUES
      (1, 1, '2025-12-14 12:00', 'A', 'B', 8000, 1200, 300, 'done', 50000, NULL),
      (2, 1, '2025-12-14 12:00', 'A', 'B', 8000, 1200, 300, 'done', 10, NULL),
      (3, 2, '2025-12-14 12:00', 'A', 'B', 8000, 1200, -5, 'cancel', 900, '2025-12-14 12:15'),
      (4, 3, '2025-12-14 23:45', 'A', 'B', 8000, 1200, 300, 'done', 500, NULL),
      (5, 4, '2025-12-15 00:00', 'A', 'B', 8000, 1200, 300, 'done', 500, NULL),
      (6, 5, '2025-12-14 12:00', 'A', 'B', 8000, 1200, 300, 'done', -10, NULL);
    INSERT INTO bids VALUES
      (1, 1, '2025-12-14 12:01', '2025-12-14 12:02', '2025-12-14 12:24', 'done', 0, 0, 390),
      (2, 2, '2025-12-14 12:01', '2025-12-14 12:02', '2025-12-14 12:24', 'done', 0, 0, 900),
      (3, 3, '2025-12-14 23:46', '2025-12-14 23:48', '2025-12-15 00:00', 'done', 1000, 60, 500),
      (4, 5, '2025-12-14 12:01', '2025-12-14 12:02', '2025-12-14 12:24', 'done', 0, 0, 390)
  `)
  try {
    const { rows } = await client.query(query.replaceAll('buddee.', 'pg_temp.'))
    const eligible = rows.filter(row => row.eligible)
    assert.equal(eligible.length, 4)
    assert.equal(eligible.find(row => row.id === '1').final_price, 50000)
    assert.equal(eligible.find(row => row.id === '1').accepted_bid_price, 390)
    assert.equal(Number(eligible.find(row => row.id === '1').pickup_km), 0)
    assert.equal(eligible.find(row => row.id === '2').final_price, null)
    assert.ok(eligible.find(row => row.id === '2').cancelled_at)
    assert.equal(eligible.find(row => row.id === '3').completed_at, null)
    assert.equal(eligible.find(row => row.id === '5').final_price, null)
    assert.ok(rows.find(row => !row.eligible).exclusions.includes('duplicate_order'))
    assert.ok(!rows.some(row => row.id === '4'))
  } finally {
    await client.query('ROLLBACK')
  }
})

test('PostgreSQL service on imported history returns stable results and no future matches', { skip: !databaseUrl }, async t => {
  const pool = new pg.Pool({ connectionString: databaseUrl })
  t.after(() => pool.end())
  const get = createPricingService(pool)
  const order = parsePricingOrder({
    orderId: 'pricing-integration', createdAt: '2025-12-15T12:00:00.000Z', routeDistanceKm: 5,
    routeDurationMinutes: 15, pickupDistanceKm: 1, pickupDurationMinutes: 4,
    destinationZone: '53', passengerPrice: 340,
    economics: { costPerKm: 12, targetHourlyIncome: 600, commissionRate: 0.2, additionalCosts: 20 }
  })
  const output = await get(order)
  assert.ok(output.historyRevision)
  assert.equal(output.historyCutoff, '2025-12-15T00:00:00.000Z')
  assert.ok(output.analytics.matchedTrips >= 30)
  assert.ok(output.pricing.recommendedPrice >= output.pricing.minimumTargetPrice)
  assert.deepEqual(await get(order), output)
  const beforeHistory = await get({ ...order, createdAt: Date.parse('2025-12-01T00:00:00.000Z') })
  assert.equal(beforeHistory.analytics.matchedTrips, 0)
  assert.equal(beforeHistory.destination.demandLevel, 'UNKNOWN')
})

test('server authenticates the HTTP request and uses the same price in the assistant', { skip: !databaseUrl }, async t => {
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const { WebSocket } = await import('ws')
  const token = 'test_pricing_driver_local_only'
  const server = spawn(process.execPath, ['dist/server.js'], {
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', DATABASE_URL: databaseUrl,
      APP_ACTORS: JSON.stringify([{ id: 'pricing-test', role: 'driver', token }]),
      DRIVEE_ALLOWED_ORIGINS: 'http://localhost:5173'
    }
  })
  t.after(() => server.kill())
  const address = await Promise.race([
    once(server.stdout, 'data').then(([chunk]) => /127\.0\.0\.1:(\d+)/.exec(String(chunk))?.[1]),
    once(server, 'exit').then(([code]) => { throw new Error('Test server exited with code ' + code) })
  ])
  assert.ok(address)
  const ts = '2025-12-15 12:00:00'
  const economics = { costPerKm: 12, targetHourlyIncome: 600, commissionRate: 0.2, additionalCosts: 20 }
  const url = 'http://127.0.0.1:' + address + '/api/pricing/recommendation'
  assert.equal((await fetch(url, { method: 'POST' })).status, 401)
  const response = await fetch(url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId: '123456', createdAt: '2025-12-15T12:00:00.000Z', routeDistanceKm: 5,
      routeDurationMinutes: 15, pickupDistanceKm: 1, pickupDurationMinutes: 4, destinationZone: '53',
      passengerPrice: 340, economics })
  })
  assert.equal(response.status, 200)
  const { pricing } = await response.json()
  assert.ok(pricing.recommendedPrice > 0)

  const ws = new WebSocket('ws://127.0.0.1:' + address + '/ws/shift', { origin: 'http://localhost:5173' })
  t.after(() => ws.terminate())
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  const send = (type, payload) => ws.send(JSON.stringify({ type, event_id: type, ts, payload }))
  const reply = once(ws, 'message', { signal: AbortSignal.timeout(5000) })
  send('shift_start', { shift_id: 1, driver_id: 1, passenger_in_car: false, economics,
    filters: { min_price: null, max_pickup_m: null, excluded_zones: [] } })
  send('feed_update', { orders: [{ order_id: 123456, pickup_m: 1000, pickup_duration_s: 240,
    trip_distance_m: 5000, trip_duration_s: 900, passenger_price: 340, to_zone: 53, recommended_price: 99999 }] })
  const [message] = await reply
  assert.equal(JSON.parse(message).payload.bid, pricing.recommendedPrice)
})
