import type {IncomingMessage, ServerResponse} from 'node:http';
import {serveAnalytics} from '../analytics/http.js';
import {serveOrderAnalytics} from '../orders/analytics.js';
import {clearOrderHistory} from '../orders/queries.js';
import {serveRecommendation} from '../pricing/recommendation-http.js';
import {getRecommendation} from '../pricing/runtime.js';
import {servePricing} from '../pricing/http.js';
import {assets} from './assets.js';
import {
  authenticate,
  dashboardAuthorized,
  dashboardConfigured,
} from './auth.js';
import {dashboardSnapshot} from './dashboard.js';
import {pool} from './database.js';
import {serveReplay} from './replay-http.js';
import {refreshSessions} from './session.js';

/** Dispatches an incoming HTTP request to its endpoint. */
export async function handleHttp(
  request: IncomingMessage,
  response: ServerResponse,
) {
  const asset = assets.get(request.url ?? '');
  if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
    response
      .writeHead(200, {
        'Content-Type': `${asset.type}; charset=utf-8`,
        'Content-Security-Policy':
          "default-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'",
        'X-Content-Type-Options': 'nosniff',
      })
      .end(asset.body);
    return;
  }
  const url = new URL(request.url ?? '/', 'http://localhost');
  if (url.pathname === '/api/replay') {
    await serveReplay(request, response, url);
    return;
  }
  if (url.pathname === '/api/health' && request.method === 'GET') {
    response
      .writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      .end(JSON.stringify({status: 'ok'}));
    return;
  }
  if (
    url.pathname === '/api/pricing/recommendation' &&
    request.method === 'POST'
  ) {
    const authorization = request.headers.authorization;
    const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization ?? '')?.[1];
    if (!authenticate(authorization) && !dashboardAuthorized(token)) {
      response
        .writeHead(401, {
          'WWW-Authenticate': 'Bearer',
          'Cache-Control': 'no-store',
        })
        .end();
      return;
    }
    await serveRecommendation(request, response, getRecommendation);
    return;
  }
  const pricingRequest =
    url.pathname === '/api/pricing' && request.method === 'GET';
  const analyticsRequest =
    request.method === 'GET' &&
    (url.pathname === '/api/analytics/zones' ||
      url.pathname === '/api/analytics/stats');
  const orderAnalytics =
    request.method === 'GET'
      ? /^\/api\/orders\/([^/]+)\/analytics$/.exec(url.pathname)
      : null;
  if (
    !analyticsRequest &&
    !pricingRequest &&
    !orderAnalytics &&
    (request.url !== '/api/orders' ||
      (request.method !== 'GET' && request.method !== 'DELETE'))
  ) {
    response.writeHead(404).end();
    return;
  }
  response.setHeader('Cache-Control', 'no-store');
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(
    request.headers.authorization ?? '',
  )?.[1];
  if (request.method === 'DELETE' && !dashboardConfigured) {
    response.writeHead(503).end();
    return;
  }
  if (request.method === 'DELETE' && !dashboardAuthorized(token)) {
    response.writeHead(401, {'WWW-Authenticate': 'Bearer'}).end();
    return;
  }
  if (orderAnalytics) {
    await serveOrderAnalytics(orderAnalytics[1]!, response);
    return;
  }
  if (analyticsRequest) {
    await serveAnalytics(url, response);
    return;
  }
  if (pricingRequest) {
    await servePricing(url.searchParams, response);
    return;
  }
  if (request.method === 'DELETE') {
    await clearOrderHistory(pool);
    refreshSessions();
    response.writeHead(204).end();
    return;
  }
  const snapshot = await dashboardSnapshot();
  response
    .writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})
    .end(JSON.stringify(snapshot));
}
