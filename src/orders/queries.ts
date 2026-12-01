import type {Pool} from 'pg';
import type {Actor} from '../domain/request.js';
import type {DashboardOrder, OrderSnapshot} from './types.js';

/** Возвращает ленту участника. Пассажир видит свои заказы, водитель — свои назначения и доступные ему открытые заказы. */
export async function listOrders(
  pool: Pool,
  actor: Actor,
): Promise<OrderSnapshot[]> {
  const {rows} = await pool.query<OrderSnapshot>(
    `
    SELECT o.id, o.pickup, o.destination, o.offered_price AS "offeredPrice",
           o.status, o.driver_id AS "driverId", o.final_price AS "finalPrice",
           o.created_at AS "createdAt", o.replayed,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'driverId', r.driver_id, 'decision', r.decision,
               'price', r.price, 'updatedAt', r.updated_at, 'replayed', r.replayed
             ) ORDER BY r.updated_at, r.driver_id)
             FROM responses r
             WHERE r.order_id = o.id AND (
               ($2 = 'passenger' AND r.decision <> 'decline')
               OR ($2 = 'driver' AND r.driver_id = $1)
             )
           ), '[]'::jsonb) AS responses
    FROM orders o
    WHERE ($2 = 'passenger' AND o.passenger_id = $1)
       OR ($2 = 'driver' AND (o.driver_id = $1 OR (
         o.status = 'open'
         AND ($3 OR EXISTS (SELECT 1 FROM driver_shifts WHERE driver_id = $1))
         AND NOT EXISTS (
           SELECT 1 FROM responses r
           WHERE r.order_id = o.id AND r.driver_id = $1 AND r.decision = 'decline'
         )
       )))
    ORDER BY (o.status IN ('open', 'assigned')) DESC, o.created_at DESC, o.id
    LIMIT 100
  `,
    [actor.id, actor.role, actor.historical === true],
  );
  return rows;
}

/** Lists order snapshots for the administrator dashboard. */
export async function listDashboardOrders(
  pool: Pool,
): Promise<DashboardOrder[]> {
  const {rows} = await pool.query<DashboardOrder>(`
    SELECT o.id, o.pickup, o.destination, o.offered_price AS "offeredPrice",
           o.status, o.driver_id AS "driverId", o.final_price AS "finalPrice",
           o.created_at AS "createdAt", o.replayed,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'driverId', r.driver_id, 'decision', r.decision,
               'price', r.price, 'updatedAt', r.updated_at, 'replayed', r.replayed
             ) ORDER BY r.updated_at, r.driver_id)
             FROM responses r
             WHERE r.order_id = o.id AND r.decision <> 'decline'
           ), '[]'::jsonb) AS responses
    FROM orders o
    ORDER BY o.created_at DESC, o.id
  `);
  return rows;
}

/** Removes stored order history from the supplied database. */
export async function clearOrderHistory(pool: Pool): Promise<void> {
  await pool.query(
    'TRUNCATE TABLE orders, responses, driver_order_offers, driver_skipped_orders',
  );
}
