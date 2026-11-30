import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { defaults, parseConfig } from '../dist/pricing/config.js'
import { arrivalSlots, assessDestination, calculateEconomics, cycleDistance, dayMs, findMarket, recommend,
  weightedPercentiles } from '../dist/pricing/model.js'
import { parsePricingOrder } from '../dist/pricing/recommendation-input.js'
import { serveRecommendation } from '../dist/pricing/recommendation-http.js'

const date = Date.parse('2025-12-14T00:10:00.000Z')
const blankDemand = { days: [], slots: [], neighbors: [], knownZone: false, cityZoneCount: 0 }
const settings = { ...defaults }
const order = {
  orderId: 'current', createdAt: date, routeDistanceKm: 8, routeDurationMinutes: 24,
  pickupDistanceKm: 0, pickupDurationMinutes: 0, passengerPrice: 380,
  originZone: 'A', destinationZone: 'B', driverZone: null,
  economics: { costPerKm: 12, targetHourlyIncome: 600, commissionRate: 0.2, additionalCosts: 20, roundingStep: 10 }
}
function trips(count = 30, overrides = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: String(i), createdAt: date - ((i % 3) + 1) * dayMs - 20 * 60_000,
    completedAt: date - ((i % 3) + 1) * dayMs + 6 * 60_000,
    routeDistanceKm: 8, routeDurationMinutes: 24, pickupDistanceKm: 0, pickupDurationMinutes: 0,
    price: 380 + (i % 5) * 20, ...overrides
  }))
}

test('weighted percentiles use accumulated probability mass', () => {
  assert.deepEqual(weightedPercentiles([{ price: 100, weight: 1 }, { price: 900, weight: 7 },
    { price: 1200, weight: 2 }]), [100, 900, 900, 900, 1200])
  assert.equal(weightedPercentiles([]), null)
})

test('midnight wraps and only completed historical orders are eligible', () => {
  assert.equal(cycleDistance(1430, 10, 1440), 20)
  const history = trips()
  history.push(...trips(2, { completedAt: date, price: 1 }), ...trips(5, { id: order.orderId, price: 1 }))
  const market = findMarket(order, history, 3, settings)
  assert.equal(market.searchLevel, 1)
  assert.equal(market.matchedTrips, 30)
  assert.equal(market.percentiles[2], 420)
  assert.notEqual(market.confidence, 'HIGH')
})

test('search expands adaptively and reports sparse or missing history', () => {
  const expanded = [...trips(15), ...trips(15, { routeDistanceKm: 9.2, pickupDistanceKm: 0.8, id: 'expanded' })
    .map((trip, i) => ({ ...trip, id: 'expanded-' + i }))]
  assert.equal(findMarket(order, expanded, 3, settings).searchLevel, 2)
  assert.equal(findMarket(order, trips(15), 3, settings).searchLevel, 5)
  const absent = recommend(order, [], 0, blankDemand, settings)
  assert.equal(absent.pricing.recommendedPrice, null)
  assert.equal(absent.analytics.marketConfidence, 'INSUFFICIENT')
  assert.equal(findMarket({ ...order, routeDistanceKm: 0.8 }, trips(), 3, settings).matchedTrips, 0)
  assert.equal(findMarket({ ...order, routeDistanceKm: 80 }, trips(), 3, settings).matchedTrips, 0)
})

test('missing features reduce confidence; zero and large pickup are distinct', () => {
  const missing = findMarket({ ...order, pickupDistanceKm: null, pickupDurationMinutes: null }, trips(), 14, settings)
  assert.ok(missing.featureCoverage < 1)
  assert.equal(missing.confidence, 'LOW')
  assert.equal(findMarket({ ...order, pickupDistanceKm: 15 }, trips(), 14, settings).percentiles, null)
  assert.ok(findMarket(order, trips(), 14, settings).percentiles)
})

test('economics respects the commission, economic floor and rounded offers', () => {
  assert.equal(calculateEconomics(order).operatingCost, 116)
  assert.equal(calculateEconomics(order).breakEvenPrice, 145)
  assert.equal(calculateEconomics(order).minimumTargetPrice, 445)
  const withCommission = { ...order, economics: { ...order.economics, commissionRate: 0.4 } }
  assert.ok(calculateEconomics(withCommission).minimumTargetPrice > 445)
  const result = recommend(order, trips(), 3, blankDemand, settings)
  assert.equal(result.status, 'LOW_PROFIT')
  assert.equal(result.pricing.recommendedPrice, 450)
  assert.equal(result.pricing.competitivePrice, 450)
  assert.equal(result.pricing.priceDifference, 70)
  assert.equal(result.competition.interceptionRisk, 'UNKNOWN')
  assert.equal(recommend({ ...order, passengerPrice: 100 }, trips(), 3, blankDemand, settings).status, 'UNPROFITABLE')
  assert.equal(recommend({ ...order, passengerPrice: 600 }, trips(), 3, blankDemand, settings).status, 'VERY_PROFITABLE')
  assert.equal(recommend({ ...order, passengerPrice: 460 }, trips(), 3, blankDemand, settings).status, 'PROFITABLE')
  assert.equal(recommend({ ...order, passengerPrice: 445 }, trips(), 3, blankDemand, settings).status, 'ACCEPTABLE')
})

test('demand window crosses midnight using only the overlapping portions of each slot', () => {
  const arrival = Date.parse('2025-12-14T23:50:00.000Z')
  assert.deepEqual([...arrivalSlots(arrival, 60)], [[47, 1 / 3], [0, 1], [1, 2 / 3]])
})

test('destination compares demand, uses explicit heuristic, and preserves the economic floor', () => {
  const days = [1, 2, 3]
  const slots = days.flatMap(day => [
    { day, zone: 'B', slot: 1, created: 5, completed: 3, cancelled: 2, dropoffs: 4 },
    { day, zone: 'A', slot: 1, created: 40, completed: 7, cancelled: 33, dropoffs: 3 }
  ])
  const demand = { days, slots, neighbors: [], knownZone: true, cityZoneCount: 2 }
  assert.equal(assessDestination(order, demand, settings).demandLevel, 'VERY_LOW')
  assert.equal(assessDestination(order, demand, settings).priceAdjustment, 0)
  const result = recommend(order, trips(), 3, demand, { ...settings, demandAdjustments: [80, 0, 0, 0, 0] })
  assert.equal(result.pricing.recommendedPrice, 500)
  assert.equal(result.destination.adjustmentMethod, 'HEURISTIC')
  assert.equal(assessDestination(order, { ...demand, knownZone: false }, settings).demandLevel, 'UNKNOWN')
})

test('input distinguishes unknown from zero and rejects invalid values', () => {
  const input = { orderId: '100', createdAt: '2025-12-14T00:10:00.000Z' }
  assert.equal(parsePricingOrder(input).pickupDurationMinutes, null)
  assert.equal(parsePricingOrder({ ...input, pickupDistanceKm: 0 }).pickupDurationMinutes, 0)
  assert.equal(parsePricingOrder({ ...input, economics: { commissionRate: 0.35 } }).economics, null)
  assert.throws(() => parsePricingOrder({ ...input, createdAt: '2025-02-30T00:00:00.000Z' }), /createdAt/)
  assert.throws(() => parsePricingOrder({ ...input, economics: { commissionRate: 1 } }), /commissionRate/)
  assert.throws(() => parsePricingOrder({ ...input, passengerPrice: -1 }), /passengerPrice/)
  assert.throws(() => parseConfig('{"weights":[0,0,0,0,0,0]}'), /weights|vectors/)
  const partial = recommend({ ...order, pickupDurationMinutes: null, economics: null }, trips(), 3, blankDemand, settings)
  assert.equal(partial.pricing.marketPrice, 420)
  assert.equal(partial.pricing.recommendedPrice, null)
  assert.equal(partial.economics.approximate, true)
})

test('HTTP accepts partial inputs without a router or LLM and enforces payload limits', async t => {
  const server = createServer((request, response) => {
    void serveRecommendation(request, response, async input => recommend(input, [], 0, blankDemand, settings))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port
  const post = (body, headers = { 'Content-Type': 'application/json' }) => fetch(url, { method: 'POST', body, headers })
  const response = await post(JSON.stringify({ orderId: '1', createdAt: '2025-12-14T00:10:00.000Z' }))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).status, 'UNKNOWN')
  assert.equal((await post('{')).status, 400)
  assert.equal((await post('{}', {})).status, 415)
  assert.equal((await post('x'.repeat(20_000))).status, 413)
})
