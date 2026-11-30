import type { IncomingMessage, ServerResponse } from 'node:http'
import { clearOrderHistory } from '../orders/queries.js'
import { servePricing } from '../pricing/http.js'
import { assets } from './assets.js'
import { dashboardAuthorized, dashboardConfigured } from './auth.js'
import { dashboardSnapshot } from './dashboard.js'
import { pool } from './database.js'
import { refreshSessions } from './session.js'

export async function handleHttp(request: IncomingMessage, response: ServerResponse) {
  const asset = assets.get(request.url ?? '')
  if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
    response.writeHead(200, {
      'Content-Type': `${asset.type}; charset=utf-8`,
      'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff'
    }).end(asset.body)
    return
  }
  const url = new URL(request.url ?? '/', 'http://localhost')
  const pricingRequest = url.pathname === '/api/pricing' && request.method === 'GET'
  if (!pricingRequest && (request.url !== '/api/orders' || (request.method !== 'GET' && request.method !== 'DELETE'))) {
    response.writeHead(404).end()
    return
  }
  response.setHeader('Cache-Control', 'no-store')
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.authorization ?? '')?.[1]
  if (!dashboardConfigured) {
    response.writeHead(503).end()
    return
  }
  if (!dashboardAuthorized(token)) {
    response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
    return
  }
  if (pricingRequest) {
    await servePricing(url.searchParams, response)
    return
  }
  if (request.method === 'DELETE') {
    await clearOrderHistory(pool)
    refreshSessions()
    response.writeHead(204).end()
    return
  }
  const snapshot = await dashboardSnapshot()
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(JSON.stringify(snapshot))
}
