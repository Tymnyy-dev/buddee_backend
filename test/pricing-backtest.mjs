import pg from 'pg'
import { dayMs, findMarket } from '../dist/pricing/model.js'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()
try {
  const { rows } = await client.query(`
    SELECT id, extract(epoch FROM created_at)::float8 * 1000 AS "createdAt",
           extract(epoch FROM completed_at)::float8 * 1000 AS "completedAt",
           final_price AS price, route_km AS "routeDistanceKm", route_min AS "routeDurationMinutes",
           pickup_km AS "pickupDistanceKm", pickup_min AS "pickupDurationMinutes"
    FROM pricing.trip_features
    WHERE final_price IS NOT NULL AND completed_at IS NOT NULL AND route_km IS NOT NULL AND route_min IS NOT NULL
    ORDER BY md5(id), id LIMIT 10000
  `)
  if (rows.length < 100) throw new Error('At least 100 usable observations are required')
  rows.sort((a, b) => a.createdAt - b.createdAt)
  const later = rows.slice(Math.floor(rows.length / 2))
  const validation = later.filter((_, i) => i % Math.max(1, Math.ceil(later.length / 500)) === 0)
  const knn = []
  const baseline = []
  const pairedBaseline = []
  for (const trip of validation) {
    const history = rows.filter(row => row.id !== trip.id && row.completedAt < trip.createdAt)
    const historyDays = new Set(history.map(row => Math.floor(row.createdAt / dayMs))).size
    const order = { ...trip, orderId: trip.id, pickupDistanceKm: null, pickupDurationMinutes: null }
    const estimate = findMarket(order, history, historyDays).percentiles?.[2]
    const coefficients = fitLinearModel(history)
    const base = coefficients
      ? Math.max(1, coefficients[0] + coefficients[1] * trip.routeDistanceKm + coefficients[2] * trip.routeDurationMinutes)
      : null
    if (base !== null) baseline.push(Math.abs(base - trip.price))
    if (estimate !== undefined) {
      knn.push(Math.abs(estimate - trip.price))
      if (base !== null) pairedBaseline.push(Math.abs(base - trip.price))
    }
  }
  console.log(JSON.stringify({
    sampledTrips: rows.length, evaluatedOrders: validation.length,
    knn: summarize(knn, validation.length), baseline: summarize(baseline, validation.length),
    baselineWhereKnnAvailable: summarize(pairedBaseline, knn.length),
    insufficientFraction: (validation.length - knn.length) / validation.length
  }, null, 2))
} finally {
  await client.end()
}

function summarize(errors, total) {
  if (!errors.length) return { coverage: 0, mae: null, medianAbsoluteError: null }
  errors.sort((a, b) => a - b)
  const middle = Math.floor(errors.length / 2)
  return {
    coverage: errors.length / total,
    mae: errors.reduce((sum, error) => sum + error, 0) / errors.length,
    medianAbsoluteError: errors.length % 2 ? errors[middle] : (errors[middle - 1] + errors[middle]) / 2
  }
}

function fitLinearModel(history) {
  if (history.length < 3) return null
  // Solve the three normal equations for intercept, km and minutes.
  const matrix = Array.from({ length: 3 }, () => [0, 0, 0, 0])
  for (const row of history) {
    const x = [1, row.routeDistanceKm, row.routeDurationMinutes]
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) matrix[i][j] += x[i] * x[j]
      matrix[i][3] += x[i] * row.price
    }
  }
  for (let i = 0; i < 3; i++) {
    for (let j = i + 1; j < 3; j++) {
      if (Math.abs(matrix[j][i]) > Math.abs(matrix[i][i])) [matrix[i], matrix[j]] = [matrix[j], matrix[i]]
    }
    const pivot = matrix[i][i]
    if (Math.abs(pivot) < 1e-9) return null
    matrix[i] = matrix[i].map(value => value / pivot)
    for (let j = 0; j < 3; j++) {
      if (j === i) continue
      const multiplier = matrix[j][i]
      matrix[j] = matrix[j].map((value, k) => value - multiplier * matrix[i][k])
    }
  }
  return matrix.map(row => row[3])
}
