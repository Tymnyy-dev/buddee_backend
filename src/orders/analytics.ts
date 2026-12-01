import type {ServerResponse} from 'node:http';
import pg from 'pg';
import {readOrderArrivalDemand} from '../analytics/history.js';
import {pool} from '../server/database.js';
import {getRecommendation} from '../pricing/runtime.js';

const sourceUrl = process.env.PRICING_SOURCE_DATABASE_URL;
const history = sourceUrl
  ? new pg.Pool({
      connectionString: sourceUrl,
      connectionTimeoutMillis: 2000,
      statement_timeout: 3000,
      max: 4,
    })
  : null;
history?.on('error', (error) =>
  console.error('Idle order analytics source failed:', error.message),
);

interface AnalyticsOrder {
  id: string;
  createdAt: Date;
  pickup: string;
  destination: string;
  passengerPrice: number;
  replayed: boolean;
}

interface Route {
  id: string;
  routeDistanceKm: number | null;
  routeDurationMinutes: number | null;
}

function zone(address: string) {
  return /^Зона ([^\x00-\x1f]{1,32})$/u.exec(address)?.[1] ?? null;
}

async function findReplayRoute(
  order: Pick<AnalyticsOrder, 'createdAt' | 'passengerPrice'>,
  from: string,
  to: string,
) {
  if (!history) {
    return {status: 'SOURCE_UNAVAILABLE' as const, route: null};
  }
  try {
    const {rows} = await history.query<Route>(
      `
      SELECT order_id::text AS id,
        CASE WHEN trip_distance_m > 0 THEN trip_distance_m / 1000.0::float8 END AS "routeDistanceKm",
        CASE WHEN trip_duration_s > 0 THEN trip_duration_s / 60.0::float8 END AS "routeDurationMinutes"
      FROM buddee.orders
      WHERE from_zone = $1 AND created_ts = $2::timestamp AND to_zone = $3 AND passenger_price = $4
      LIMIT 2
    `,
      [
        from,
        order.createdAt.toISOString().slice(0, -1),
        to,
        order.passengerPrice,
      ],
    );
    if (rows.length === 1) {
      return {status: 'MATCHED' as const, route: rows[0]!};
    }
    return {
      status: rows.length
        ? ('AMBIGUOUS_REPLAY' as const)
        : ('MISSING_ROUTE' as const),
      route: null,
    };
  } catch (error) {
    console.error(
      'Order analytics source failed:',
      (error as {code?: string}).code ?? 'connection_error',
    );
    return {status: 'SOURCE_UNAVAILABLE' as const, route: null};
  }
}

/** Reads the measured trip distance from an unambiguous simulator record. */
export async function readReplayRouteDistance(
  order: Pick<AnalyticsOrder, 'pickup' | 'destination' | 'createdAt' | 'passengerPrice'>,
): Promise<number | null> {
  const from = zone(order.pickup);
  const to = zone(order.destination);
  if (!from || !to) return null;
  const {route} = await findReplayRoute(order, from, to);
  return route?.routeDistanceKm ?? null;
}

/** Serves route analytics for the requested order. */
export async function serveOrderAnalytics(
  id: string,
  response: ServerResponse,
) {
  const json = (status: number, body: unknown) =>
    response
      .writeHead(status, {'Content-Type': 'application/json; charset=utf-8'})
      .end(JSON.stringify(body));
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) {
    json(400, {code: 'invalid_order_id'});
    return;
  }
  const {
    rows: [order],
  } = await pool.query<AnalyticsOrder>(
    `
    SELECT id, created_at AS "createdAt", pickup, destination, offered_price AS "passengerPrice", replayed
    FROM orders WHERE id = $1::uuid
  `,
    [id],
  );
  if (!order) {
    json(404, {code: 'order_not_found'});
    return;
  }

  const from = order.replayed ? zone(order.pickup) : null;
  const to = order.replayed ? zone(order.destination) : null;
  const lookup =
    from && to
      ? await findReplayRoute(order, from, to)
      : {status: 'MISSING_ROUTE' as const, route: null};
  const routeDistanceKm = lookup.route?.routeDistanceKm ?? null;
  const routeDurationMinutes = lookup.route?.routeDurationMinutes ?? null;
  const features = {
    routeDistanceKm,
    routeDurationMinutes,
    pickupDistanceKm: null,
    pickupDurationMinutes: null,
  };
  const arrival =
    from && to && routeDurationMinutes !== null
      ? await readOrderArrivalDemand(
          pool,
          from,
          to,
          order.createdAt,
          routeDurationMinutes,
        )
      : null;
  const result =
    routeDistanceKm === null
      ? null
      : await getRecommendation({
          ...features,
          orderId: lookup.route?.id ?? order.id,
          createdAt: order.createdAt.getTime(),
          passengerPrice: order.passengerPrice,
          originZone: from,
          destinationZone: to,
          driverZone: null,
          economics: null,
        });
  const distribution = result?.analytics.percentiles;
  const status =
    routeDistanceKm === null
      ? lookup.status === 'MATCHED'
        ? 'MISSING_ROUTE'
        : lookup.status
      : distribution
        ? 'AVAILABLE'
        : 'INSUFFICIENT_ANALOGS';
  json(200, {
    orderId: order.id,
    passengerPrice: order.passengerPrice,
    ...features,
    status,
    market: result
      ? {
          median: distribution?.[2] ?? null,
          p25: distribution?.[1] ?? null,
          p75: distribution?.[3] ?? null,
          matchedTrips: result.analytics.matchedTrips,
          confidence: result.analytics.marketConfidence,
        }
      : null,
    recommendedPrice: result?.pricing.recommendedPrice ?? null,
    destination: arrival?.destination ?? null,
    arrivalDemandWindow: arrival?.arrivalDemandWindow ?? null,
    historyCutoff: arrival?.historyCutoff ?? result?.historyCutoff ?? null,
  });
}
