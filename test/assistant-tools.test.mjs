import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import test from 'node:test'
import pg from 'pg'
import WebSocket from 'ws'
import { changeOrder } from '../dist/orders/mutations.js'

const databaseUrl = process.env.ASSISTANT_TEST_DATABASE_URL
const token = 'test-driver-token-for-llm-only'
const dashboardToken = 'test-dashboard-token-for-llm-only'
const actor = { id: 'llm-test-driver', role: 'driver' }
const emptyDriver = { id: 'llm-empty-driver', role: 'driver', token: 'test-empty-driver-token-for-llm' }
const ts = '2025-12-19 23:30:00'

test('Drivee exposes 56 tools on its WebSocket', { skip: !databaseUrl, timeout: 15000 }, async t => {
  const db = new pg.Pool({ connectionString: databaseUrl })
  t.after(() => db.end())
  const { rows: [existing] } = await db.query("SELECT to_regclass('orders') AS orders, to_regclass('pricing.history_import') AS history")
  assert.deepEqual(existing, { orders: null, history: null }, 'Use a fresh disposable database')
  for (const file of ['schema.sql', 'pricing/recommendation-schema.sql']) {
    await db.query(await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8'))
  }
  await db.query(`
    INSERT INTO pricing.history_import (revision, cutoff, quality)
    VALUES (gen_random_uuid(), '2025-12-15', '{}');
    INSERT INTO pricing.recommendation_demand
    SELECT day::date, zone, slot, orders, 0, 0, CASE WHEN slot = 47 THEN
      CASE zone WHEN '7' THEN 30 WHEN '3' THEN 10 ELSE 5 END ELSE 0 END
    FROM generate_series('2025-11-24'::timestamp, '2025-12-14'::timestamp, '1 day') day
    CROSS JOIN (VALUES ('3'), ('5'), ('7')) z(zone)
    CROSS JOIN (VALUES (0), (1), (47)) s(slot)
    CROSS JOIN LATERAL (SELECT CASE
      WHEN slot = 1 THEN CASE WHEN extract(isodow FROM day) >= 6 THEN 3 WHEN zone = '5' THEN 4 ELSE 1 END
      WHEN slot = 0 AND extract(isodow FROM day) >= 6 THEN CASE zone WHEN '3' THEN 20 ELSE 12 END
      WHEN slot = 47 THEN CASE zone WHEN '3' THEN 20 WHEN '5' THEN 40 ELSE 0 END
      ELSE 12 END AS orders) counts;
    INSERT INTO pricing.zone_distances VALUES ('3', '7', 1), ('3', '5', 4);
    INSERT INTO pricing.trip_features
      (id, created_at, completed_at, route_km, route_min, pickup_km, pickup_min, final_price, exclusions)
    SELECT 'example-' || n, '2025-12-12 23:30'::timestamp - (n % 3) * interval '7 days',
      '2025-12-13 00:00'::timestamp - (n % 3) * interval '7 days',
      8, 20, 0, 0, CASE WHEN n <= 10 THEN 400 WHEN n <= 20 THEN 500 ELSE 600 END, '{}'
    FROM generate_series(1, 30) n;
    INSERT INTO pricing.trip_features
      (id, created_at, completed_at, route_km, route_min, pickup_km, pickup_min, final_price, exclusions)
    SELECT 'long-' || n, '2025-12-10 12:00'::timestamp - (n % 3) * interval '1 day',
      '2025-12-10 13:00'::timestamp - (n % 3) * interval '1 day', 15, 50, 3, 10, 500, '{}'
    FROM generate_series(1, 15) n;
  `)
  const assigned = randomUUID()
  await db.query(`
    INSERT INTO orders (id, passenger_id, create_request_id, pickup, destination, offered_price,
                        status, driver_id, final_price, created_at, completed_at)
    VALUES ($1, 'p', 'assigned', 'A', 'B', 300, 'assigned', $2, 500, now() - interval '2 days', NULL),
      (gen_random_uuid(), 'p', 'today', 'A', 'B', 300, 'completed', $2, 701, now(), now()),
      (gen_random_uuid(), 'p', 'legacy', 'A', 'B', 300, 'completed', $2, 999, now(), NULL),
      (gen_random_uuid(), 'p', 'other', 'A', 'B', 300, 'completed', 'other', 999, now(), now()),
      (gen_random_uuid(), 'p', 'dst-early', 'A', 'B', 300, 'completed', $2, 20, now(), '2025-11-02 05:30Z'),
      (gen_random_uuid(), 'p', 'dst-late', 'A', 'B', 300, 'completed', $2, 30, now(), '2025-11-02 06:30Z'),
      (gen_random_uuid(), 'p', 'dst-previous', 'A', 'B', 300, 'completed', $2, 99, now(), '2025-11-02 03:59Z')
  `, [assigned, actor.id])
  await changeOrder(db, actor, { type: 'order.complete', orderId: assigned })
  assert.ok((await db.query('SELECT completed_at FROM orders WHERE id = $1', [assigned])).rows[0].completed_at)

  await db.query(`
    WITH midnight AS (SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS at)
    INSERT INTO driver_shift_events (driver_id, kind, occurred_at)
    SELECT $1, kind, at + time_offset
    FROM midnight CROSS JOIN (VALUES
      ('started', interval '-12 hours'), ('ended', interval '-10 hours'), ('started', interval '-1 hour')
    ) e(kind, time_offset)
    ORDER BY at + time_offset
  `, [actor.id])
  await db.query(`
    INSERT INTO driver_shifts (driver_id, started_at)
    VALUES ($1, (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 hour')
  `, [actor.id])
  await db.query(`
    INSERT INTO driver_shift_events (driver_id, kind, occurred_at)
    VALUES ($1, 'started', '2025-11-02 03:30Z'), ($1, 'ended', '2025-11-02 08:30Z'),
           ('other', 'started', '2025-11-02 03:30Z'), ('other', 'ended', '2025-11-02 08:30Z')
  `, [actor.id])

  const server = spawn(process.execPath, ['dist/server.js'], {
    env: {
      PATH: process.env.PATH, DATABASE_URL: databaseUrl, HOST: '127.0.0.1', PORT: '0',
      APP_ACTORS: JSON.stringify([{ ...actor, token }, emptyDriver]),
      DASHBOARD_TOKEN: dashboardToken, DASHBOARD_LLM_TEST_MODE: '1'
    },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  t.after(() => server.kill())
  const lines = createInterface({ input: server.stdout })
  const port = await Promise.race([
    once(lines, 'line').then(([line]) => line.match(/:(\d+)\/ws/)?.[1]),
    once(server, 'exit').then(([code]) => assert.fail(`Server exited with code ${code}`))
  ])
  assert.ok(port)

  async function connect(authToken) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/shift`, {
      origin: 'http://localhost:5173',
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : {}
    })
    t.after(() => ws.terminate())
    await once(ws, 'open')
    let index = 0
    const send = (type, payload, at = ts, event_id = `e${++index}`) => {
      ws.send(JSON.stringify({ type, payload, event_id, ts: at }))
      return event_id
    }
    const request = async (type, payload, at, eventId) => {
      const received = once(ws, 'message')
      const id = send(type, payload, at, eventId)
      const [bytes] = await received
      const reply = JSON.parse(bytes)
      assert.equal(reply.reply_to_event_id, id)
      return reply
    }
    const callWithEvent = async (name, args = {}) => {
      const id = `e${++index}`
      const frames = new Promise(resolve => {
        const received = []
        const onMessage = bytes => {
          const frame = JSON.parse(bytes)
          if (frame.reply_to_event_id !== id) return
          received.push(frame)
          if (received.length === 2 || frame.payload.status && frame.payload.status !== 'ok') {
            ws.off('message', onMessage)
            resolve(received)
          }
        }
        ws.on('message', onMessage)
      })
      send('llm_tool_call', { name, arguments: args }, ts, id)
      const [reply, event] = await frames
      assert.equal(reply.type, 'llm_tool_result')
      assert.equal(reply.payload.name, name)
      assert.equal(typeof reply.payload.message, 'string')
      assert.ok(reply.payload.message.trim())
      assert.doesNotMatch(reply.payload.message, /\b(?:undefined|NaN)\b/)
      return { id, result: reply.payload, event }
    }
    return { send, request, callWithEvent, call: async (name, args = {}, at) => {
      const reply = await request('llm_tool_call', { name, arguments: args }, at)
      assert.equal(reply.type, 'llm_tool_result')
      assert.equal(reply.payload.name, name)
      assert.equal(typeof reply.payload.message, 'string')
      assert.ok(reply.payload.message.trim())
      assert.doesNotMatch(reply.payload.message, /\b(?:undefined|NaN)\b/)
      return reply.payload
    } }

  }

  const guest = await connect()
  const list = await guest.request('llm_tools_list', {})
  assert.equal(list.type, 'llm_tools')
  assert.equal(list.payload.tools.length, 56)
  assert.equal(new Set(list.payload.tools.map(tool => tool.name)).size, 56)
  assert.equal((await guest.call('get_average_order_price', { time_zone: 'UTC' })).status, 'unauthorized')
  assert.equal((await guest.call('get_driver_statistics', { time_zone: 'UTC' })).status, 'unauthorized')
  assert.equal((await guest.call('get_area_demand', { zone_id: '5' })).status, 'invalid_arguments')
  assert.equal((await guest.call('get_area_demand', { zone_id: 42 })).status, 'unknown_zone')
  assert.equal((await guest.call('get_area_demand', { zone_id: 5 })).data.zone.expected_orders, 40)
  assert.equal((await guest.call('get_area_demand', { zone_id: 7 })).data.zone.expected_orders, 10)
  assert.deepEqual((await guest.call('get_best_demand_zones')).data.zones.map(zone => zone.zone_id), [5, 3, 7])
  assert.equal((await guest.call('get_destination_demand_forecast', { zone_id: 3 })).status, 'invalid_arguments')
  const arrival = await guest.call('get_destination_demand_forecast', { zone_id: 3, arrival_in_minutes: 30 })
  assert.equal(arrival.data.starts_at, '2025-12-20T00:00:00.000Z')
  assert.equal(arrival.data.zone.expected_orders, 20)
  assert.equal((await guest.call('get_today_income', { time_zone: 'UTC' })).status, 'unauthorized')
  const hotspots = await guest.call('get_nearby_hotspots', { zone_id: 3 })
  assert.equal(hotspots.status, 'ok')
  assert.deepEqual(hotspots.data.zones.map(zone => [zone.zone_id, zone.distance_km]), [[5, 4]])
  const emptyHotspots = await guest.call('get_nearby_hotspots', { zone_id: 3, radius_km: 3 })
  assert.deepEqual(emptyHotspots.data.zones, [])
  assert.match(emptyHotspots.message, /нет зон с высоким прогнозом спроса/)
  assert.equal((await guest.call('get_nearby_hotspots', { zone_id: 123 })).status, 'unknown_zone')
  const trend = await guest.call('get_demand_trend')
  assert.equal(trend.data.trend, 'falling')
  assert.equal(trend.data.change_in_expected_orders, -16)
  assert.equal(trend.data.windows[1].starts_at, '2025-12-20T00:00:00.000Z')
  const low = await guest.call('get_low_demand_zones')
  assert.deepEqual(low.data.zones.map(zone => zone.zone_id), [7])
  const peak = await guest.call('get_next_demand_peak')
  assert.equal(peak.data.starts_at, '2025-12-20T23:30:00.000Z')
  const destinations = await guest.call('get_popular_destinations')
  assert.deepEqual(destinations.data.destinations.map(zone => [zone.zone_id, zone.expected_dropoffs]),
    [[7, 30], [3, 10], [5, 5]])
  const actual = await guest.call('get_area_activity_history', { zone_id: 5 }, '2025-12-15 10:00:00')
  assert.equal(actual.status, 'ok')
  assert.equal(actual.data.date, '2025-12-14')
  assert.equal(actual.data.totals.created, 55)
  assert.equal(actual.data.slots.length, 48)
  assert.equal(actual.data.slots[47].created, 40)
  assert.equal((await guest.call('get_area_activity_history', { zone_id: 5 })).status, 'insufficient_data')
  assert.equal((await guest.call('get_area_activity_history', { zone_id: 5, date: '2025-02-30' })).status, 'invalid_arguments')
  assert.equal((await guest.call('get_area_activity_history', { zone_id: 99, date: '2025-12-14' })).status, 'unknown_zone')
  assert.equal((await guest.call('get_shift_end_recommendation')).data.recommendation, 'continue_shift')
  const quietShift = await guest.call('get_shift_end_recommendation', {}, '2025-12-20 04:00:00')
  assert.equal(quietShift.data.recommendation, 'end_shift')
  assert.equal(quietShift.data.expected_orders, 0)
  const relocation = await guest.call('get_relocation_recommendation', { from_zone_id: 3 })
  assert.equal(relocation.data.zone.zone_id, 5)
  assert.equal(relocation.data.zone.change_in_expected_orders, 20)
  const nearest = await guest.call('get_nearest_profitable_zone', { from_zone_id: 3 })
  assert.equal(nearest.data.zone.zone_id, 5)
  assert.equal((await guest.call('get_nearest_profitable_zone', { from_zone_id: 3, radius_km: 3 })).data.zone, null)
  const compare = await guest.call('evaluate_stay_vs_move', { from_zone_id: 3, to_zone_id: 5 }, '2025-12-19 23:55:00')
  assert.equal(compare.data.starts_at, '2025-12-20T00:00:00.000Z')
  assert.equal(compare.data.recommendation, 'stay')
  assert.equal(compare.data.change_in_expected_orders, -8)
  const waiting = await guest.call('get_optimal_waiting_location', { from_zone_id: 3 })
  assert.equal(waiting.data.recommended_zone_id, 5)
  assert.equal((await guest.call('get_optimal_waiting_location', { from_zone_id: 3, radius_km: 3 })).data.recommended_zone_id, 3)
  const access = await guest.call('get_zone_accessibility', { from_zone_id: 5, to_zone_id: 3, speed_kmh: 30 })
  assert.equal(access.data.estimated_minutes, 8)
  assert.equal(access.data.distance_km, 4)
  assert.equal((await guest.call('get_zone_accessibility', { from_zone_id: 5, to_zone_id: 5 })).data.estimated_minutes, 0)
  assert.equal((await guest.call('get_zone_accessibility', { from_zone_id: 5, to_zone_id: 7 })).status, 'insufficient_data')
  assert.equal((await guest.call('get_zone_accessibility', { from_zone_id: 99, to_zone_id: 3 })).status, 'unknown_zone')
  assert.equal((await guest.call('calculate_relocation_cost', { distance_m: 5000 })).status, 'shift_required')
  const forecast = (await guest.call('get_demand_forecast')).data
  assert.equal(forecast.starts_at, '2025-12-20T00:30:00.000Z')
  assert.equal(forecast.zones[0].zone_id, 3)
  assert.equal((await guest.call('compare_areas', { zone_a_id: 3, zone_b_id: 5 }, '2025-12-20 00:30:00')).data.tie, true)
  const sparse = await guest.call('compare_areas', { zone_a_id: 3, zone_b_id: 5 }, '2025-12-20 01:00:00')
  assert.equal(sparse.status, 'insufficient_data')
  assert.equal(sparse.data.winner_zone_id, null)
  assert.equal((await guest.call('get_best_shift_time')).data.starts_at, '2025-12-19T23:30:00.000Z')
  const tomorrow = { date: '2025-12-20' }
  assert.equal((await guest.call('get_best_shift_time', tomorrow)).data.starts_at, '2025-12-20T23:30:00.000Z')
  assert.equal((await guest.call('get_best_shift_time', { date: '2025-12-18' })).status, 'invalid_arguments')
  assert.equal((await guest.call('get_best_shift_start_area')).data.zone.zone_id, 5)
  const plan = await guest.call('get_shift_plan', { shift_hours: 2 }, '2025-12-20 21:45:00')
  assert.equal(plan.status, 'ok')
  assert.equal(plan.data.shift.starts_at, '2025-12-20T22:00:00.000Z')
  assert.equal(plan.data.shift.city_expected_orders, 60)
  assert.equal(plan.data.break.starts_at, '2025-12-20T22:30:00.000Z')
  const pause = await guest.call('get_best_break_time', tomorrow)
  assert.equal(pause.data.starts_at, '2025-12-20T01:00:00.000Z')
  assert.equal(pause.data.city_expected_orders, 0)
  const hours = await guest.call('get_best_working_hours', tomorrow)
  assert.deepEqual(hours.data.hours.map(hour => hour.city_expected_orders), [60, 53])
  const periods = await guest.call('compare_shift_periods', tomorrow)
  assert.equal(periods.data.first.expected_orders_per_hour, 0)
  assert.equal(periods.data.second.expected_orders_per_hour, 10)
  assert.equal(periods.data.winner, 'second')
  assert.equal((await guest.call('compare_shift_periods', { first_start_hour: 18 })).status, 'invalid_arguments')
  const schedule = await guest.call('get_work_schedule', { shift_hours: 2 })
  assert.equal(schedule.data.days.length, 7)
  assert.equal(schedule.data.days[0].date, '2025-12-20')
  assert.equal(schedule.data.days[6].date, '2025-12-26')
  assert.ok(schedule.data.days.every(day => Date.parse(day.shift.ends_at) - Date.parse(day.shift.starts_at) === 2 * 3600000))
  const workingDays = await guest.call('get_best_working_days')
  assert.deepEqual(workingDays.data.days.map(day => day.weekday), [6, 7, 1, 2, 3, 4, 5])
  assert.equal(workingDays.data.days[0].observation_days, 3)
  assert.equal((await guest.call('get_destination_score', { zone_id: 3, arrival_in_minutes: 30 })).data.zone.expected_orders, 20)
  const comparison = await guest.call('compare_areas', { zone_a_id: 3, zone_b_id: 5 })
  assert.equal(comparison.data.winner_zone_id, 5)
  assert.equal(comparison.message, 'Выше спрос в зоне 5.')
  const invalidComparison = await guest.call('compare_areas', { zone_a_id: 5, zone_b_id: 5 })
  assert.equal(invalidComparison.status, 'invalid_arguments')
  assert.equal(invalidComparison.message, 'Для сравнения нужны две разные зоны')
  assert.equal((await guest.call('evaluate_order')).status, 'shift_required')

  const driver = await connect(token)
  const stats = await driver.call('get_driver_statistics', { time_zone: 'UTC' })
  const today = await driver.call('get_today_income', { time_zone: 'UTC' })
  assert.equal(today.status, 'ok')
  assert.deepEqual(today.data, stats.data)
  assert.equal(stats.status, 'ok')
  assert.equal(stats.data.gross_earnings_rub, 1201)
  assert.equal(stats.data.completed_orders, 2)
  assert.equal(stats.data.potentially_incomplete, true)
  assert.equal((await driver.call('get_driver_statistics', { time_zone: 'Bad/Zone' })).status, 'invalid_arguments')

  const hourly = await driver.call('get_income_per_hour', { time_zone: 'UTC' })
  assert.equal(hourly.status, 'ok')
  assert.ok(hourly.data.recorded_shift_seconds > 0 && hourly.data.recorded_shift_seconds < 86400)
  assert.equal(hourly.data.earnings_in_recorded_shifts_rub, 1201)
  assert.equal(hourly.data.gross_income_per_hour_rub,
    Math.round(1201 * 3600 / hourly.data.recorded_shift_seconds * 100) / 100)
  const goal = await driver.call('get_daily_goal_progress', { time_zone: 'UTC', goal_rub: 2000 })
  assert.equal(goal.data.remaining_rub, 799)
  assert.equal(goal.data.progress_percent, 60.05)
  assert.equal(goal.data.goal_reached, false)
  assert.equal((await driver.call('get_daily_goal_progress', { time_zone: 'UTC', goal_rub: 1000 })).data.goal_reached, true)
  assert.equal((await driver.call('get_daily_goal_progress', { time_zone: 'UTC', goal_rub: 0 })).status, 'invalid_arguments')
  const performance = await driver.call('compare_driver_performance', { time_zone: 'UTC' })
  assert.equal(performance.data.result, 'higher')
  assert.equal(performance.data.today.is_partial, true)
  assert.equal(performance.data.yesterday.is_partial, false)
  assert.equal(performance.data.yesterday.recorded_shift_seconds, 3 * 3600)
  assert.equal(performance.data.gross_earnings_change_rub, 1201)
  const summary = await driver.call('get_shift_summary', { time_zone: 'UTC' })
  assert.equal(summary.data.active, true)
  assert.equal(summary.data.ends_at, null)
  assert.equal(summary.data.average_order_price_rub, 600.5)
  assert.equal(summary.data.potentially_incomplete, true)
  assert.equal((await guest.call('get_shift_summary', { time_zone: 'UTC' })).status, 'unauthorized')
  const average = await driver.call('get_average_order_price', { time_zone: 'Pacific/Kiritimati' })
  assert.equal(average.status, 'ok')
  assert.equal(average.data.average_order_price_rub, 600.5)
  assert.equal(average.data.completed_orders, 2)
  assert.equal(average.data.potentially_incomplete, true)
  assert.equal(average.data.local_date, new Intl.DateTimeFormat('sv-SE', { timeZone: 'Pacific/Kiritimati' }).format(new Date()))
  assert.equal((await driver.call('get_average_order_price', { time_zone: 'Bad/Zone' })).status, 'invalid_arguments')
  const emptySession = await connect(emptyDriver.token)
  const emptyAverage = await emptySession.call('get_average_order_price', { time_zone: 'UTC' })
  assert.equal(emptyAverage.data.average_order_price_rub, null)
  assert.match(emptyAverage.message, /нет завершённых заказов/)
  assert.equal(emptyAverage.data.completed_orders, 0)
  assert.equal(emptyAverage.data.potentially_incomplete, false)

  assert.equal((await emptySession.call('get_income_per_hour', { time_zone: 'UTC' })).status, 'insufficient_data')
  assert.equal((await emptySession.call('get_shift_summary', { time_zone: 'UTC' })).status, 'insufficient_data')

  const shift = {
    shift_id: 1, driver_id: 1, filters: { min_price: 1000, max_pickup_m: null, excluded_zones: [] },
    passenger_in_car: false, economics: { commissionRate: 0.1, costPerKm: 10, targetHourlyIncome: 300, additionalCosts: 0 }
  }
  driver.send('shift_start', shift)
  const pickupStrategy = await driver.call('get_optimal_pickup_distance')
  assert.equal(pickupStrategy.status, 'ok')
  assert.deepEqual(pickupStrategy.data.recommended_group.pickup_distance, { from_km: 0, to_km_exclusive: 1 })
  assert.equal(pickupStrategy.data.recommended_group.median_net_income_per_hour_rub, 1110)
  assert.equal(pickupStrategy.data.recommended_group.observation_days, 3)
  assert.equal(pickupStrategy.data.groups.length, 2)
  const tripStrategy = await driver.call('get_optimal_trip_distance')
  assert.deepEqual(tripStrategy.data.recommended_group.trip_distance, { from_km: 5, to_km_exclusive: 10 })
  const types = await driver.call('get_best_order_types')
  assert.equal(types.data.recommended_group.samples, 30)
  assert.equal(types.data.groups[1].trip_distance.from_km, 10)
  const [heatmap, highlighted] = await Promise.all([
    guest.callWithEvent('show_demand_heatmap'), driver.callWithEvent('show_profitable_zones')
  ])
  assert.equal(heatmap.event.type, 'map_display')
  assert.equal(heatmap.event.payload.layout.length, 3)
  assert.equal(heatmap.event.payload.zones.length, 3)
  assert.deepEqual(highlighted.event.payload.zones.map(zone => zone.zone_id), [5])
  assert.equal((await guest.call('start_shift')).status, 'unauthorized')
  assert.equal((await guest.call('set_max_pickup_distance', { distance_m: 2000 })).status, 'shift_required')
  const moveCost = await driver.call('calculate_relocation_cost', { distance_m: 5000 })
  assert.equal(moveCost.data.estimated_cost_rub, 50)
  const order = { order_id: 1, pickup_m: 0, to_zone: 5, trip_distance_m: 8000, trip_duration_s: 1200, passenger_price: 400 }
  await driver.request('feed_update', { orders: [order, { ...order, order_id: 2 }] })
  assert.equal((await driver.call('evaluate_order')).status, 'order_ambiguous')
  const recommendedPrice = await driver.call('get_recommended_price', { order_id: 1 })
  assert.equal(recommendedPrice.data.recommended_price_rub, 500)
  assert.match(recommendedPrice.message, /Рекомендуемая цена — 500 ₽/)
  assert.equal((await driver.call('evaluate_order', { order_id: 1 })).data.net_income_rub, 280)
  assert.equal((await driver.call('evaluate_order', { order_id: 3 })).status, 'order_unavailable')
  await driver.request('feed_update', { orders: [order] })
  assert.equal((await driver.call('evaluate_order')).data.order_id, 1)
  assert.equal((await driver.call('get_minimum_price')).data.minimum_target_price_rub, 200)
  assert.equal((await driver.call('calculate_trip_profit')).data.net_income_rub, 280)
  assert.equal((await driver.call('calculate_hourly_income')).data.net_hourly_income_rub, 840)
  assert.equal((await driver.call('get_market_price')).data.market_price_rub, 500)
  const priceStrategy = await driver.call('get_price_strategy', { price_rub: 650 })
  assert.equal(priceStrategy.data.recommendation, 'lower')
  assert.equal(priceStrategy.data.suggested_price_rub, 500)
  assert.equal((await driver.call('get_price_strategy', { price_rub: 100 })).data.recommendation, 'raise')
  assert.equal((await driver.call('get_price_strategy')).data.recommendation, 'hold')
  const range = (await driver.call('get_price_range')).data
  assert.deepEqual([range.p25_rub, range.median_rub, range.p75_rub], [400, 500, 600])
  assert.equal(range.matched_trips, 30)
  assert.equal(range.history_cutoff, '2025-12-15T00:00:00.000Z')
  assert.equal((await driver.call('get_price_competitiveness')).status, 'invalid_arguments')
  for (const [price_rub, position] of [[399, 'below_market'], [400, 'within_market'], [500, 'within_market'],
    [600, 'within_market'], [601, 'above_market']]) {
    assert.equal((await driver.call('get_price_competitiveness', { price_rub })).data.position, position)
  }
  assert.equal((await driver.call('get_pickup_cost')).data.pickup_cost_rub, 0)
  await driver.request('feed_update', { orders: [{ ...order, pickup_m: 1500 }] })
  assert.equal((await driver.call('get_pickup_cost')).data.pickup_cost_rub, 15)
  assert.equal((await driver.call('get_price_per_km')).data.price_per_km_rub, 50)
  const minimumFilter = await driver.callWithEvent('set_minimum_order_price', { price_rub: 450 })
  assert.equal(minimumFilter.event.type, 'state_sync')
  assert.equal(minimumFilter.event.payload.filters.min_price, 450)
  const distanceFilter = await driver.callWithEvent('set_max_pickup_distance', { distance_m: 2000 })
  assert.equal(distanceFilter.event.payload.filters.max_pickup_m, 2000)
  const excluded = await driver.callWithEvent('exclude_area', { zone_id: 5 })
  assert.deepEqual(excluded.event.payload.filters.excluded_zones, [5])
  assert.equal(excluded.result.message, 'Зона 5 исключена из фильтра заказов.')
  assert.deepEqual((await driver.callWithEvent('exclude_area', { zone_id: 5 })).result.data.filters.excluded_zones, [5])
  assert.equal((await driver.callWithEvent('show_profitable_zones')).event.payload.zones.length, 0)
  const target = await driver.callWithEvent('set_target_hourly_income', { income_rub: 800 })
  assert.equal(target.event.payload.target_hourly_income_rub, 800)
  assert.equal(target.result.data.pricing_ready, true)
  await driver.request('feed_update', { orders: [order] })
  assert.equal((await driver.call('get_minimum_price')).data.minimum_target_price_rub, 386)
  const action = await driver.request('driver_utterance', { text: 'бери' })
  assert.equal(action.payload.driver_decision.order_id, 1)

  guest.send('shift_start', { ...shift, economics: null })
  await guest.request('feed_update', { orders: [{ ...order, trip_duration_s: null }, {
    ...order, order_id: 2, trip_distance_m: 50000, pickup_m: 500
  }, {
    ...order, order_id: 3, trip_distance_m: 0, passenger_price: null
  }] })
  assert.equal((await guest.call('get_market_price')).status, 'order_ambiguous')
  assert.equal((await guest.call('calculate_trip_profit', { order_id: 1 })).status, 'insufficient_data')
  assert.equal((await guest.call('get_market_price', { order_id: 1 })).data.market_price_rub, 500)
  assert.equal((await guest.call('get_price_range', { order_id: 2 })).status, 'insufficient_data')
  assert.equal((await guest.call('get_pickup_cost', { order_id: 2 })).status, 'insufficient_data')
  assert.equal((await guest.call('get_price_per_km', { order_id: 3 })).status, 'insufficient_data')

  const started = await emptySession.callWithEvent('start_shift')
  assert.equal(started.event.payload.shift_active, true)
  assert.equal((await db.query('SELECT count(*)::int AS total FROM driver_shifts WHERE driver_id = $1',
    [emptyDriver.id])).rows[0].total, 1)
  const pending = await emptySession.callWithEvent('set_target_hourly_income', { income_rub: 800 })
  assert.equal(pending.result.data.pricing_ready, false)
  emptySession.send('shift_start', shift)
  await emptySession.request('feed_update', { orders: [order] })
  assert.equal((await emptySession.call('get_minimum_price')).data.minimum_target_price_rub, 386)
  const busyOrderId = randomUUID()
  await db.query(`
    INSERT INTO orders (id, passenger_id, create_request_id, pickup, destination, offered_price, status, driver_id, final_price)
    VALUES ($1, 'test', 'busy', 'A', 'B', 300, 'assigned', $2, 300)
  `, [busyOrderId, emptyDriver.id])
  assert.equal((await emptySession.call('end_shift')).status, 'driver_busy')
  await changeOrder(db, emptyDriver, { type: 'order.complete', orderId: busyOrderId })
  const ended = await emptySession.callWithEvent('end_shift')
  assert.equal(ended.event.payload.shift_active, false)
  assert.equal((await db.query('SELECT count(*)::int AS total FROM driver_shifts WHERE driver_id = $1',
    [emptyDriver.id])).rows[0].total, 0)
  const replayedStart = await emptySession.request('llm_tool_call', { name: 'start_shift', arguments: {} }, ts, started.id)
  assert.equal(replayedStart.payload.status, 'ok')
  assert.equal((await db.query('SELECT count(*)::int AS total FROM driver_shifts WHERE driver_id = $1',
    [emptyDriver.id])).rows[0].total, 0)
  assert.equal((await emptySession.call('get_optimal_pickup_distance')).status, 'shift_required')

  const dashboardUrl = `ws://127.0.0.1:${port}/dashboard/ws`
  const unauthenticated = new WebSocket(dashboardUrl)
  t.after(() => unauthenticated.terminate())
  await once(unauthenticated, 'open')
  const rejected = once(unauthenticated, 'close')
  unauthenticated.send(JSON.stringify({ type: 'dashboard.llm.list', requestId: 'before-auth' }))
  assert.equal((await rejected)[0], 4401)

  const dashboard = new WebSocket(dashboardUrl)
  t.after(() => dashboard.terminate())
  await once(dashboard, 'open')
  const firstSnapshot = once(dashboard, 'message')
  dashboard.send(JSON.stringify({ type: 'dashboard.auth', token: dashboardToken }))
  assert.equal(JSON.parse((await firstSnapshot)[0]).llm_test_mode, true)
  let dashboardSequence = 0
  function panelRequest(action, fields = {}) {
    const requestId = String(++dashboardSequence)
    return new Promise(resolve => {
      const handle = raw => {
        const answer = JSON.parse(raw)
        if (answer.requestId === requestId) {
          dashboard.off('message', handle)
          resolve(answer)
        }
      }
      dashboard.on('message', handle)
      dashboard.send(JSON.stringify({ type: 'dashboard.llm.' + action, requestId, ...fields }))
    })
  }
  const panelCall = (name, args = {}, driverId = 'test id not registered in APP_ACTORS') =>
    panelRequest('call', { driver_id: driverId, ts, payload: { name, arguments: args } })
  const catalog = await panelRequest('list')
  assert.deepEqual(catalog.frames[0].payload.tools, list.payload.tools)
  const panelDemand = await panelCall('get_best_demand_zones', {}, null)
  assert.equal(panelDemand.frames[0].payload.status, 'ok')
  assert.equal(panelDemand.frames[0].payload.message, (await guest.call('get_best_demand_zones')).message)
  assert.equal((await panelCall('show_demand_heatmap')).frames[1].type, 'map_display')
  const arbitraryDriver = 'test id not registered in APP_ACTORS'
  const contextApplied = await panelRequest('context', {
    driver_id: arbitraryDriver, context: { economics: shift.economics, order }
  })
  assert.equal(contextApplied.active, true)
  assert.equal((await panelCall('evaluate_order')).frames[0].payload.data.net_income_rub, 280)
  assert.equal((await panelCall('set_minimum_order_price', { price_rub: 450 })).frames[1].payload.filters.min_price, 450)
  const statsById = await panelCall('get_today_income', { time_zone: 'UTC' }, actor.id)
  assert.equal(statsById.frames[0].payload.data.gross_earnings_rub, 1201)
  assert.equal((await panelCall('evaluate_order')).frames[0].payload.status, 'shift_required')
  assert.equal((await panelCall('start_shift')).frames[1].payload.shift_active, true)
  assert.equal((await db.query('SELECT count(*)::int AS total FROM driver_shifts WHERE driver_id = $1',
    [arbitraryDriver])).rows[0].total, 1)
  const panelBusy = randomUUID()
  await db.query(`
    INSERT INTO orders (id, passenger_id, create_request_id, pickup, destination, offered_price, status, driver_id, final_price)
    VALUES ($1, 'test', 'panel-busy', 'A', 'B', 300, 'assigned', $2, 300)
  `, [panelBusy, arbitraryDriver])
  assert.equal((await panelCall('end_shift')).frames[0].payload.status, 'driver_busy')
  await changeOrder(db, { id: arbitraryDriver, role: 'driver' }, { type: 'order.complete', orderId: panelBusy })
  assert.equal((await panelCall('end_shift')).frames[1].payload.shift_active, false)

  process.env.DATABASE_URL = databaseUrl
  const { readDriverPerformance, readDriverStatistics, readShiftSummary } = await import('../dist/assistant/statistics.js')
  const { pool } = await import('../dist/server/database.js')
  t.after(() => pool.end())
  const repeatedHour = await readDriverStatistics(actor.id, 'America/New_York', new Date('2025-11-02T15:00Z'))
  assert.equal(repeatedHour.gross_earnings_rub, 50)
  assert.equal(repeatedHour.completed_orders, 2)
  const [dstToday, dstYesterday] = await readDriverPerformance(actor.id, 'America/New_York', new Date('2025-11-02T15:00Z'))
  assert.equal(dstToday.recorded_shift_seconds, 4.5 * 3600)
  assert.equal(dstToday.earnings_in_recorded_shifts_rub, 50)
  assert.equal(dstYesterday.recorded_shift_seconds, 0.5 * 3600)
  assert.equal(dstYesterday.earnings_in_recorded_shifts_rub, 99)
  const closedShift = await readShiftSummary(actor.id, 'America/New_York', new Date('2025-11-02T15:00Z'))
  assert.equal(closedShift.active, false)
  assert.equal(closedShift.duration_seconds, 5 * 3600)
  assert.equal(closedShift.gross_earnings_rub, 149)
  const empty = await readDriverStatistics(actor.id, 'UTC', new Date('2025-11-10T15:00Z'))
  assert.equal(empty.gross_earnings_rub, 0)
  assert.equal(empty.completed_orders, 0)
})
