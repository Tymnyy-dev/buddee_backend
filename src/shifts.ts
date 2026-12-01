import type {Pool, PoolClient} from 'pg';
import {RequestError, requireRole} from './domain/request.js';
import type {Actor} from './domain/request.js';

/** Reads the timeline of persisted driver shift transitions. */
export async function listShiftEvents(pool: Pool) {
  const {rows} = await pool.query<{
    driverId: string;
    kind: 'started' | 'ended';
    occurredAt: Date;
  }>(`
    SELECT driver_id AS "driverId", kind, occurred_at AS "occurredAt"
    FROM driver_shift_events
    ORDER BY id DESC
    LIMIT 100
  `);
  return rows;
}

/** Checks whether an actor has an active shift. */
export async function shiftStatus(pool: Pool, actor: Actor): Promise<boolean> {
  requireRole(actor, 'driver');
  if (actor.historical) {
    return true;
  }
  const {rowCount} = await pool.query(
    'SELECT 1 FROM driver_shifts WHERE driver_id = $1',
    [actor.id],
  );
  return rowCount === 1;
}

/** Записывает событие при смене статуса. При закрытии смены снимает отклики на открытые заказы в той же транзакции. */
export async function changeShift(
  pool: Pool,
  actor: Actor,
  active: boolean,
): Promise<void> {
  requireRole(actor, 'driver');
  if (actor.historical) {
    throw new RequestError('forbidden', 'Historical drivers use replay events');
  }
  if (active) {
    await pool.query(
      `
      WITH started AS (
        INSERT INTO driver_shifts (driver_id) VALUES ($1)
        ON CONFLICT DO NOTHING
        RETURNING driver_id, started_at
      )
      INSERT INTO driver_shift_events (driver_id, kind, occurred_at)
      SELECT driver_id, 'started', started_at FROM started
    `,
      [actor.id],
    );
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const {rowCount} = await client.query(
      'SELECT 1 FROM driver_shifts WHERE driver_id = $1 FOR UPDATE',
      [actor.id],
    );
    if (rowCount === 1) {
      const {rowCount: assigned} = await client.query(
        "SELECT 1 FROM orders WHERE driver_id = $1 AND status = 'assigned'",
        [actor.id],
      );
      if (assigned) {
        throw new RequestError(
          'driver_busy',
          'Complete the assigned order before ending the shift',
        );
      }
      await client.query(
        `
        INSERT INTO driver_skipped_orders (driver_id, order_id)
        SELECT f.driver_id, f.order_id
        FROM driver_order_offers f
        JOIN orders o ON o.id = f.order_id
        WHERE f.driver_id = $1 AND f.hidden
          AND o.status = 'open'
          AND NOT EXISTS (SELECT 1 FROM responses r
            WHERE r.driver_id = f.driver_id AND r.order_id = f.order_id
              AND r.decision IN ('accept', 'counter'))
        ON CONFLICT DO NOTHING
        `,
        [actor.id],
      );
      await client.query(
        `
        DELETE FROM responses r USING orders o
        WHERE r.driver_id = $1 AND r.order_id = o.id AND o.status = 'open'
      `,
        [actor.id],
      );
      await client.query('DELETE FROM driver_shifts WHERE driver_id = $1', [
        actor.id,
      ]);
      await client.query(
        "INSERT INTO driver_shift_events (driver_id, kind, occurred_at) VALUES ($1, 'ended', clock_timestamp())",
        [actor.id],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Удерживает блокировку смены до конца транзакции, чтобы она не закрылась во время отклика или назначения. */
export async function requireActiveShift(client: PoolClient, driverId: string) {
  const {rowCount} = await client.query(
    'SELECT 1 FROM driver_shifts WHERE driver_id = $1 FOR UPDATE',
    [driverId],
  );
  if (!rowCount) {
    throw new RequestError('shift_inactive', 'Driver has no active shift');
  }
}
