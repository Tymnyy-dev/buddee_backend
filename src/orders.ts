import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'

export interface Actor {
  id: string
  role: 'passenger' | 'driver'
  historical?: true
}

export const replayDriverId = /^replay-driver-[0-9]{1,19}$/

export interface Command {
  type: string
  requestId: string
  [field: string]: unknown
}

type OrderStatus = 'open' | 'assigned' | 'cancelled' | 'completed'

interface LockedOrder {
  id: string
  passenger_id: string
  driver_id: string | null
  offered_price: number
  status: OrderStatus
}

interface OrderResponse {
  driverId: string
  decision: 'accept' | 'counter' | 'decline'
  price: number | null
  updatedAt: string
  replayed: boolean
}

export interface OrderSnapshot {
  id: string
  pickup: string
  destination: string
  offeredPrice: number
  status: OrderStatus
  driverId: string | null
  finalPrice: number | null
  createdAt: Date
  replayed: boolean
  responses: OrderResponse[]
}

type DashboardOrder = Pick<OrderSnapshot,
  'id' | 'pickup' | 'destination' | 'offeredPrice' | 'status' | 'driverId' | 'finalPrice' | 'createdAt' | 'replayed' | 'responses'
>

const roles = new Map<string, Actor['role']>([
  ['order.respond', 'driver'],
  ['order.select', 'passenger'],
  ['order.cancel', 'passenger'],
  ['order.complete', 'driver']
])

export class RequestError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function requireRole(actor: Actor, role: Actor['role']) {
  if (actor.role !== role) throw new RequestError('forbidden', 'Action unavailable for this role')
}

function address(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 300) {
    throw new RequestError('invalid_address', 'Address must contain 1 to 300 characters')
  }
  return value.trim()
}

function price(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new RequestError('invalid_price', 'Price must be a positive integer in rubles')
  }
  return value
}

function replayTimestamp(value: unknown): string | null {
  if (value === undefined) return null
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    const time = new Date(value)
    if (Number.isFinite(time.getTime()) && time.toISOString() === value && time.getUTCFullYear() > 0) return value
  }
  throw new RequestError('invalid_replay_time', 'Expected replayAt in UTC ISO format with milliseconds')
}

export async function listOrders(pool: Pool, actor: Actor): Promise<OrderSnapshot[]> {
  const { rows } = await pool.query<OrderSnapshot>(`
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
  `, [actor.id, actor.role, actor.historical === true])
  return rows
}

export async function listDashboardOrders(pool: Pool): Promise<DashboardOrder[]> {
  const { rows } = await pool.query<DashboardOrder>(`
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
  `)
  return rows
}

export async function listShiftEvents(pool: Pool) {
  const { rows } = await pool.query<{
    driverId: string
    kind: 'started' | 'ended'
    occurredAt: Date
  }>(`
    SELECT driver_id AS "driverId", kind, occurred_at AS "occurredAt"
    FROM driver_shift_events
    ORDER BY id DESC
    LIMIT 100
  `)
  return rows
}

export async function clearOrderHistory(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE TABLE orders, responses')
}

export async function shiftStatus(pool: Pool, actor: Actor): Promise<boolean> {
  requireRole(actor, 'driver')
  if (actor.historical) return true
  const { rowCount } = await pool.query('SELECT 1 FROM driver_shifts WHERE driver_id = $1', [actor.id])
  return rowCount === 1
}

export async function changeShift(pool: Pool, actor: Actor, active: boolean): Promise<void> {
  requireRole(actor, 'driver')
  if (actor.historical) throw new RequestError('forbidden', 'Historical drivers use replay events')
  if (active) {
    await pool.query(`
      WITH started AS (
        INSERT INTO driver_shifts (driver_id) VALUES ($1)
        ON CONFLICT DO NOTHING
        RETURNING driver_id, started_at
      )
      INSERT INTO driver_shift_events (driver_id, kind, occurred_at)
      SELECT driver_id, 'started', started_at FROM started
    `, [actor.id])
    return
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rowCount } = await client.query('SELECT 1 FROM driver_shifts WHERE driver_id = $1 FOR UPDATE', [actor.id])
    if (rowCount === 1) {
      const { rowCount: assigned } = await client.query(
        "SELECT 1 FROM orders WHERE driver_id = $1 AND status = 'assigned'", [actor.id]
      )
      if (assigned) throw new RequestError('driver_busy', 'Complete the assigned order before ending the shift')
      await client.query(`
        DELETE FROM responses r USING orders o
        WHERE r.driver_id = $1 AND r.order_id = o.id AND o.status = 'open'
      `, [actor.id])
      await client.query('DELETE FROM driver_shifts WHERE driver_id = $1', [actor.id])
      await client.query(
        "INSERT INTO driver_shift_events (driver_id, kind, occurred_at) VALUES ($1, 'ended', clock_timestamp())",
        [actor.id]
      )
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function requireActiveShift(client: PoolClient, driverId: string) {
  const { rowCount } = await client.query('SELECT 1 FROM driver_shifts WHERE driver_id = $1 FOR UPDATE', [driverId])
  if (!rowCount) throw new RequestError('shift_inactive', 'Driver has no active shift')
}

export async function changeOrder(pool: Pool, actor: Actor, data: Command): Promise<string> {
  if (data.type === 'order.create') {
    requireRole(actor, 'passenger')
    const { rows: [created] } = await pool.query<{ id: string }>(`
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
    `, [
      randomUUID(), actor.id, data.requestId,
      address(data.pickup), address(data.destination), price(data.price), replayTimestamp(data.replayAt)
    ])
    if (!created) throw new RequestError('request_conflict', 'requestId was used for another order')
    return created.id
  }

  const role = roles.get(data.type)
  if (!role) throw new RequestError('unknown_action', 'Unknown action')
  requireRole(actor, role)
  if (typeof data.orderId !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(data.orderId)) {
    throw new RequestError('invalid_order', 'Expected a UUID orderId')
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [order] } = await client.query<LockedOrder>(
      'SELECT id, passenger_id, driver_id, offered_price, status FROM orders WHERE id = $1 FOR UPDATE',
      [data.orderId]
    )
    if (!order) throw new RequestError('order_not_found', 'Order unavailable')
    const owner = actor.role === 'passenger' && order.passenger_id === actor.id
    const assignedDriver = actor.role === 'driver' && order.driver_id === actor.id
    const visible = owner || assignedDriver || (actor.role === 'driver' && order.status === 'open')
    if (!visible) throw new RequestError('order_not_found', 'Order unavailable')

    if (data.type === 'order.complete') {
      if (!assignedDriver || order.status !== 'assigned') {
        throw new RequestError('order_unavailable', 'Order is unavailable for completion')
      }
      await client.query("UPDATE orders SET status = 'completed' WHERE id = $1", [order.id])
    } else {
      const replayCancellation = data.type === 'order.cancel' && owner &&
        order.status === 'assigned' && replayDriverId.test(order.driver_id ?? '')
      if (order.status !== 'open' && !replayCancellation) {
        throw new RequestError('order_unavailable', 'Order is closed')
      }
      switch (data.type) {
        case 'order.respond':
          if (!actor.historical) await requireActiveShift(client, actor.id)
          await respond(client, actor, data, order)
          break
        case 'order.select':
          await selectDriver(client, data, order)
          break
        case 'order.cancel':
          await client.query("UPDATE orders SET status = 'cancelled', driver_id = NULL, final_price = NULL WHERE id = $1", [order.id])
          break
      }
    }

    await client.query('COMMIT')
    return order.id
  } catch (error) {
    await client.query('ROLLBACK')
    if (error instanceof Error && 'constraint' in error &&
        error.constraint === 'orders_one_assignment_per_driver_idx') {
      throw new RequestError('driver_busy', 'Driver already has an assigned order')
    }
    throw error
  } finally {
    client.release()
  }
}

async function respond(client: PoolClient, actor: Actor, data: Command, order: LockedOrder) {
  const { decision } = data
  if (decision !== 'accept' && decision !== 'counter' && decision !== 'decline') {
    throw new RequestError('invalid_decision', 'Expected accept, counter or decline')
  }
  let proposedPrice: number | null = null
  if (decision === 'accept') proposedPrice = order.offered_price
  if (decision === 'counter') proposedPrice = price(data.price)
  await client.query(`
    INSERT INTO responses (order_id, driver_id, decision, price, updated_at, replayed)
    VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()), $5 IS NOT NULL)
    ON CONFLICT (order_id, driver_id) DO UPDATE
    SET decision = EXCLUDED.decision, price = EXCLUDED.price,
        updated_at = EXCLUDED.updated_at, replayed = EXCLUDED.replayed
  `, [order.id, actor.id, decision, proposedPrice, actor.historical ? replayTimestamp(data.replayAt) : null])
}

async function selectDriver(client: PoolClient, data: Command, order: LockedOrder) {
  if (typeof data.driverId !== 'string' || !data.driverId || data.driverId.length > 80) {
    throw new RequestError('invalid_driver', 'Expected a driverId')
  }
  const expectedPrice = price(data.price)
  if (!replayDriverId.test(data.driverId)) await requireActiveShift(client, data.driverId)
  const { rows: [response] } = await client.query<{ price: number }>(`
    SELECT price FROM responses WHERE order_id = $1 AND driver_id = $2 AND decision <> 'decline'
  `, [order.id, data.driverId])
  if (!response || response.price !== expectedPrice) {
    throw new RequestError('response_changed', 'Driver response is unavailable at this price')
  }
  await client.query(`
    UPDATE orders SET status = 'assigned', driver_id = $2, final_price = $3 WHERE id = $1
  `, [order.id, data.driverId, response.price])
}
