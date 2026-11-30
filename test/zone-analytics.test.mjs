import assert from 'node:assert/strict'
import test from 'node:test'
import pg from 'pg'
import { demandSlots, isWeekend, readHistory } from '../dist/analytics/history.js'
import { dayMs } from '../dist/pricing/model.js'

test('zone demand applies the actual historical day to slots across midnight', () => {
  assert.deepEqual(demandSlots(1430, 60), [
    { dayOffset: 0, slot: 47, weight: 1 / 3 },
    { dayOffset: 1, slot: 0, weight: 1 },
    { dayOffset: 1, slot: 1, weight: 2 / 3 }
  ])
  const friday = Date.parse('2025-12-12T00:00:00.000Z') / dayMs
  assert.equal(isWeekend(friday), false)
  assert.equal(isWeekend(friday + 1), true)
})

test('zone analytics uses the snapshot across periods and sparse routes',
  { skip: !process.env.PRICING_TEST_DATABASE_URL }, async t => {
    const pool = new pg.Pool({ connectionString: process.env.PRICING_TEST_DATABASE_URL })
    t.after(() => pool.end())
    const zone = await readHistory(pool, '53', null, 'weekday', 735)
    assert.equal(zone.historyCutoff, '2025-12-15T00:00:00.000Z')
    assert.equal(zone.originDemand.startMinute, 720)
    assert.equal(zone.originDemand.durationMinutes, 30)
    assert.equal(zone.marketExample, null)

    const hour = await readHistory(pool, '53', '53', 'weekday', 720)
    assert.equal(hour.marketExample.period, 'hour')
    assert.equal(hour.marketExample.status, 'AVAILABLE')
    assert.ok(hour.marketExample.p25 <= hour.marketExample.median)
    assert.ok(hour.marketExample.p75 >= hour.marketExample.median)
    assert.ok(hour.destinationDemand.startMinute > 720)

    const fallback = await readHistory(pool, '53', '16', 'weekday', 720)
    assert.equal(fallback.marketExample.period, 'day')
    assert.equal(fallback.marketExample.samples, 5)

    const weekend = await readHistory(pool, '53', '53', 'weekend', 1425)
    assert.ok(weekend.destinationDemand.startMinute + weekend.destinationDemand.durationMinutes > 1440)
    assert.ok(weekend.originDemand.observationDays < zone.originDemand.observationDays)
    assert.ok(weekend.destinationDemand.observationDays < weekend.originDemand.observationDays)

    const absent = await readHistory(pool, 'missing-zone', '53', 'weekday', 720)
    assert.equal(absent.originDemand.level, 'UNKNOWN')
    assert.equal(absent.marketExample.status, 'INSUFFICIENT_ROUTE')
    assert.equal(absent.destinationDemand, null)
  })
