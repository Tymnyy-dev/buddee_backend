import { performance } from 'node:perf_hooks'
import { dayMs, recommend } from '../dist/pricing/model.js'

const sizeList = [1000, 10_000]
const date = Date.parse('2025-12-14T12:10:00.000Z')
const demand = { days: [], slots: [], neighbors: [], knownZone: false, cityZoneCount: 0 }
const order = {
  orderId: 'current', createdAt: date, routeDistanceKm: 9, routeDurationMinutes: 24,
  pickupDistanceKm: 2, pickupDurationMinutes: 6, passengerPrice: 380,
  originZone: 'A', destinationZone: 'B', driverZone: null,
  economics: { costPerKm: 12, targetHourlyIncome: 600, commissionRate: 0.2, additionalCosts: 20, roundingStep: 10 }
}

for (const size of sizeList) {
  const history = Array.from({ length: size }, (_, i) => ({
    ...order,
    id: String(i), createdAt: date - (1 + i % 10) * dayMs + (i % 60) * 60_000,
    completedAt: date - (1 + i % 10) * dayMs + (45 + i % 60) * 60_000,
    routeDistanceKm: 8 + (i % 20) / 10, pickupDistanceKm: 1.5 + (i % 20) / 20,
    routeDurationMinutes: 18 + (i % 12), pickupDurationMinutes: 3 + (i % 7), price: 200 + i % 500
  }))
  const run = () => recommend(order, history, 10, demand)
  for (let i = 0; i < 20; i++) run()
  const times = Array.from({ length: 100 }, () => {
    const start = performance.now()
    run()
    return performance.now() - start
  }).sort((a, b) => a - b)
  console.log(JSON.stringify({ size, samples: times.length, medianMs: times[49], p95Ms: times[94], maxMs: times.at(-1) }))
}
