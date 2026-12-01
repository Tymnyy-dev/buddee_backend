import {randomUUID} from 'node:crypto';
import type {Pool, PoolClient} from 'pg';
import {replayDriverId, RequestError, requireRole} from '../domain/request.js';
import type {Actor, Command} from '../domain/request.js';
import {requireActiveShift} from '../shifts.js';
import type {LockedOrder} from './types.js';

const roles = new Map<string, Actor['role']>([
  ['order.respond', 'driver'],
  ['order.select', 'passenger'],
  ['order.cancel', 'passenger'],
  ['order.complete', 'driver'],
]);

function address(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 300) {
    throw new RequestError(
      'invalid_address',
      'Address must contain 1 to 300 characters',
    );
  }
  return value.trim();
}

function price(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 2147483647
  ) {
    throw new RequestError(
      'invalid_price',
      'Price must be a positive integer in rubles',
    );
  }
  return value;
}

function replayTimestamp(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  ) {
    const time = new Date(value);
    if (
      Number.isFinite(time.getTime()) &&
      time.toISOString() === value &&
      time.getUTCFullYear() > 0
    ) {
      return value;
    }
  }
  throw new RequestError(
    'invalid_replay_time',
    'Expected replayAt in UTC ISO format with milliseconds',
  );
}

/** Создаёт заказ или меняет его состояние с учётом роли, доступа и текущего статуса. */
export async function changeOrder(
  pool: Pool,
  actor: Actor,
  data: Command,
  requireCurrentOffer = false,
  offerId?: string,
): Promise<string> {
  if (data.type === 'order.create') {
    requireRole(actor, 'passenger');
    // Повтор запроса возвращает прежний ID, если параметры заказа совпадают.
    const {
      rows: [created],
    } = await pool.query<{id: string}>(
      `
      INSERT INTO orders (id, passenger_id, create_request_id, pickup, destination, offered_price, created_at, replayed)
      VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()), $7 IS NOT NULL)
      ON CONFLICT (passenger_id, create_request_id) DO UPDATE
      SET create_request_id = EXCLUDED.create_request_id
      WHERE orders.pickup = EXCLUDED.pickup
        AND orders.destination = EXCLUDED.destination
        AND orders.offered_price = EXCLUDED.offered_price
        AND orders.replayed = EXCLUDED.replayed
        AND (NOT orders.replayed OR orders.created_at = EXCLUDED.created_at)
      RETURNING id
    `,
      [
        randomUUID(),
        actor.id,
        data.requestId,
        address(data.pickup),
        address(data.destination),
        price(data.price),
        replayTimestamp(data.replayAt),
      ],
    );
    if (!created) {
      throw new RequestError(
        'request_conflict',
        'requestId was used for another order',
      );
    }
    return created.id;
  }

  const role = roles.get(data.type);
  if (!role) {
    throw new RequestError('unknown_action', 'Unknown action');
  }
  requireRole(actor, role);
  if (
    typeof data.orderId !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(data.orderId)
  ) {
    throw new RequestError('invalid_order', 'Expected a UUID orderId');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Блокировка строки сериализует конкурирующие изменения одного заказа.
    const {
      rows: [order],
    } = await client.query<LockedOrder>(
      'SELECT id, passenger_id, driver_id, offered_price, status FROM orders WHERE id = $1 FOR UPDATE',
      [data.orderId],
    );
    if (!order) {
      throw new RequestError('order_not_found', 'Order unavailable');
    }
    const owner = actor.role === 'passenger' && order.passenger_id === actor.id;
    const assignedDriver =
      actor.role === 'driver' && order.driver_id === actor.id;
    const visible =
      owner ||
      assignedDriver ||
      (actor.role === 'driver' && order.status === 'open');
    if (!visible) {
      throw new RequestError('order_not_found', 'Order unavailable');
    }

    if (data.type === 'order.complete') {
      if (!assignedDriver || order.status !== 'assigned') {
        throw new RequestError(
          'order_unavailable',
          'Order is unavailable for completion',
        );
      }
      await client.query(
        "UPDATE orders SET status = 'completed', completed_at = clock_timestamp() WHERE id = $1",
        [order.id],
      );
    } else {
      // В историческом прогоне отмена может прийти после назначения водителя.
      const replayCancellation =
        data.type === 'order.cancel' &&
        owner &&
        order.status === 'assigned' &&
        replayDriverId.test(order.driver_id ?? '');
      if (order.status !== 'open' && !replayCancellation) {
        throw new RequestError('order_unavailable', 'Order is closed');
      }
      switch (data.type) {
        case 'order.respond':
          if (!actor.historical) {
            await requireActiveShift(client, actor.id);
          }
          if (requireCurrentOffer) {
            const {rows: [offer]} = await client.query<{
              current: boolean;
              responded_price: number | null;
            }>(
              `SELECT
                EXISTS (SELECT 1 FROM driver_order_offers
                  WHERE driver_id = $1 AND order_id = $2
                    AND NOT hidden
                    AND ($3::uuid IS NULL OR offer_id = $3)) AS current,
                (SELECT price FROM responses
                  WHERE driver_id = $1 AND order_id = $2
                    AND decision IN ('accept', 'counter')) AS responded_price`,
              [actor.id, order.id, offerId ?? null],
            );
            const proposed = data.decision === 'counter'
              ? price(data.price)
              : order.offered_price;
            if (offer?.responded_price != null) {
              if (offer.responded_price === proposed) break;
              throw new RequestError('offer_already_responded', 'Price already sent');
            }
            if (!offer?.current) {
              throw new RequestError('order_unavailable', 'Order offer is unavailable');
            }
          }
          await respond(client, actor, data, order);
          break;
        case 'order.select':
          await selectDriver(client, data, order);
          break;
        case 'order.cancel':
          await client.query(
            "UPDATE orders SET status = 'cancelled', driver_id = NULL, final_price = NULL WHERE id = $1",
            [order.id],
          );
          break;
      }
    }

    await client.query('COMMIT');
    return order.id;
  } catch (error) {
    await client.query('ROLLBACK');
    if (
      error instanceof Error &&
      'constraint' in error &&
      error.constraint === 'orders_one_assignment_per_driver_idx'
    ) {
      throw new RequestError(
        'driver_busy',
        'Driver already has an assigned order',
      );
    }
    throw error;
  } finally {
    client.release();
  }
}

async function respond(
  client: PoolClient,
  actor: Actor,
  data: Command,
  order: LockedOrder,
) {
  const {decision} = data;
  if (
    decision !== 'accept' &&
    decision !== 'counter' &&
    decision !== 'decline'
  ) {
    throw new RequestError(
      'invalid_decision',
      'Expected accept, counter or decline',
    );
  }
  let proposedPrice: number | null = null;
  if (decision === 'accept') {
    proposedPrice = order.offered_price;
  }
  if (decision === 'counter') {
    proposedPrice = price(data.price);
  }
  await client.query(
    `
    INSERT INTO responses (order_id, driver_id, decision, price, updated_at, replayed)
    VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()), $5 IS NOT NULL)
    ON CONFLICT (order_id, driver_id) DO UPDATE
    SET decision = EXCLUDED.decision, price = EXCLUDED.price,
        updated_at = EXCLUDED.updated_at, replayed = EXCLUDED.replayed
  `,
    [
      order.id,
      actor.id,
      decision,
      proposedPrice,
      actor.historical ? replayTimestamp(data.replayAt) : null,
    ],
  );
}

/** Назначает водителя, если его актуальная ставка совпадает с ценой, которую подтвердил пассажир. */
async function selectDriver(
  client: PoolClient,
  data: Command,
  order: LockedOrder,
) {
  if (
    typeof data.driverId !== 'string' ||
    !data.driverId ||
    data.driverId.length > 80
  ) {
    throw new RequestError('invalid_driver', 'Expected a driverId');
  }
  const expectedPrice = price(data.price);
  if (!replayDriverId.test(data.driverId)) {
    await requireActiveShift(client, data.driverId);
  }
  const {
    rows: [response],
  } = await client.query<{price: number}>(
    `
    SELECT price FROM responses WHERE order_id = $1 AND driver_id = $2 AND decision <> 'decline'
  `,
    [order.id, data.driverId],
  );
  if (!response || response.price !== expectedPrice) {
    throw new RequestError(
      'response_changed',
      'Driver response is unavailable at this price',
    );
  }
  await client.query(
    `
    UPDATE orders SET status = 'assigned', driver_id = $2, final_price = $3 WHERE id = $1
  `,
    [order.id, data.driverId, response.price],
  );
}
