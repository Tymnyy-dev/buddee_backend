import { createServer } from 'node:http'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import pg from 'pg'
import { WebSocket, WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import {
  changeOrder, changeShift, clearOrderHistory, listDashboardOrders, listOrders, listShiftEvents,
  RequestError, shiftStatus
} from './orders.js'
import type { Actor, Command, OrderSnapshot } from './orders.js'

type ServerMessage =
  | { type: 'session.ready'; actor: Actor }
  | { type: 'orders.snapshot'; orders: OrderSnapshot[] }
  | ({ type: 'dashboard.snapshot' } & Awaited<ReturnType<typeof dashboardSnapshot>>)
  | { type: 'dashboard.cleared' }
  | { type: 'ack'; requestId: string; orders: OrderSnapshot[] }
  | { type: 'ack'; requestId: string; orderId: string }
  | { type: 'ack'; requestId: string; active: boolean }
  | { type: 'error'; requestId?: string; code: string; message: string }

interface Session {
  heartbeat(): void
  refresh(): Promise<void>
}

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')

const credentials = new Map<string, Actor>()
const driverIds = new Set<string>()
const configuredActors: unknown = JSON.parse(process.env.APP_ACTORS ?? '[]')
if (!Array.isArray(configuredActors)) {
  throw new Error('APP_ACTORS must be a JSON array')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCommand(value: unknown): value is Command {
  return isRecord(value) && typeof value.type === 'string' &&
    typeof value.requestId === 'string' &&
    value.requestId.length > 0 && value.requestId.length <= 80
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

const replayKey = process.env.REPLAY_DRIVER_KEY
if (replayKey && !/^[a-f0-9]{64}$/.test(replayKey)) {
  throw new Error('REPLAY_DRIVER_KEY must be a 32-byte lowercase hex key')
}

const dashboardToken = process.env.DASHBOARD_TOKEN
if (dashboardToken && !/^[A-Za-z0-9_-]{24,}$/.test(dashboardToken)) {
  throw new Error('DASHBOARD_TOKEN must contain at least 24 URL-safe characters')
}
const dashboardKey = dashboardToken ? Buffer.from(digest(dashboardToken), 'hex') : undefined

for (const entry of configuredActors as unknown[]) {
  const { id, role, token } = isRecord(entry) ? entry : {}
  // Existing .env files may still contain passenger accounts.
  if (role === 'passenger') continue
  if (typeof id !== 'string' || !id.trim() || id.length > 80 || /^replay-driver-\d+$/.test(id) ||
      role !== 'driver' ||
      typeof token !== 'string' || !/^[A-Za-z0-9_-]{24,}$/.test(token)) {
    throw new Error('Invalid actor in APP_ACTORS')
  }
  const key = digest(token)
  if (credentials.has(key) || driverIds.has(id)) throw new Error('Duplicate driver or token')
  driverIds.add(id)
  credentials.set(key, { id, role })
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 })
pool.on('error', error => console.error('Idle database connection failed:', error.message))
await pool.query('SELECT 1 FROM orders LIMIT 0')
await pool.query('SELECT 1 FROM driver_shifts LIMIT 0')
await pool.query('SELECT 1 FROM driver_shift_events LIMIT 0')

const assetFiles = [
  ['/', 'index.html', 'text/html'],
  ['/dashboard.css', 'dashboard.css', 'text/css'],
  ['/dashboard.js', 'dashboard.js', 'text/javascript']
] as const
const assets = new Map<string, { body: Buffer; type: string }>(await Promise.all(
  assetFiles.map(async ([path, file, type]) => [
    path, { body: await readFile(new URL(`../src/dashboard/${file}`, import.meta.url)), type }
  ] as const)
))

function authenticate(authorization: string | undefined) {
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization ?? '')?.[1]
  if (!token) return undefined
  const configured = credentials.get(digest(token))
  if (configured || !replayKey) return configured

  const replay = /^(replay-driver-\d{1,19})_([a-f0-9]{64})$/.exec(token)
  const [, id, signature] = replay ?? []
  if (!id || !signature) return undefined
  const expected = createHmac('sha256', Buffer.from(replayKey, 'hex')).update(id).digest()
  if (timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
    return { id, role: 'driver', historical: true } satisfies Actor
  }
}

function dashboardAuthorized(token: unknown) {
  return dashboardKey !== undefined && typeof token === 'string' &&
    timingSafeEqual(Buffer.from(digest(token), 'hex'), dashboardKey)
}

async function dashboardSnapshot() {
  const [orders, shiftEvents] = await Promise.all([listDashboardOrders(pool), listShiftEvents(pool)])
  return { orders, shiftEvents }
}

function refreshSessions() {
  for (const session of sessions) void session.refresh()
}

async function handleHttp(request: IncomingMessage, response: ServerResponse) {
  const asset = assets.get(request.url ?? '')
  if (asset && (request.method === 'GET' || request.method === 'HEAD')) {
    response.writeHead(200, {
      'Content-Type': `${asset.type}; charset=utf-8`,
      'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff'
    }).end(asset.body)
    return
  }
  if (request.url !== '/api/orders' || (request.method !== 'GET' && request.method !== 'DELETE')) {
    response.writeHead(404).end()
    return
  }
  response.setHeader('Cache-Control', 'no-store')
  const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.authorization ?? '')?.[1]
  if (!dashboardKey) {
    response.writeHead(503).end()
    return
  }
  if (!dashboardAuthorized(token)) {
    response.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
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

const server = createServer((request, response) => {
  void handleHttp(request, response).catch(error => {
    console.error('HTTP request failed:', error instanceof Error ? error.message : error)
    response.writeHead(500).end()
  })
})
const wss = new WebSocketServer({ noServer: true, maxPayload: 8192 })
const sessions = new Set<Session>()

server.on('upgrade', (request, socket, head) => {
  if (request.url === '/dashboard/ws') {
    wss.handleUpgrade(request, socket, head, startDashboard)
    return
  }
  const authorization = request.headers.authorization
  const actor: Actor | undefined = authorization === undefined
    ? { id: `anonymous:${randomUUID()}`, role: 'passenger' }
    : authenticate(authorization)
  if (request.url !== '/ws' || !actor) {
    const status = request.url === '/ws' ? '401 Unauthorized' : '404 Not Found'
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    return
  }
  wss.handleUpgrade(request, socket, head, ws => startSession(
    ws,
    async () => ({ type: 'orders.snapshot', orders: await listOrders(pool, actor) }),
    (payload, binary) => receive(ws, actor, payload, binary),
    { type: 'session.ready', actor }
  ))
})

function send(ws: WebSocket, message: ServerMessage) {
  if (ws.readyState !== WebSocket.OPEN) return
  if (ws.bufferedAmount > 1024 * 1024) {
    ws.terminate()
    return
  }
  ws.send(JSON.stringify(message))
}

async function receive(ws: WebSocket, actor: Actor, payload: RawData, binary: boolean) {
  let requestId: string | undefined
  try {
    if (binary || !Buffer.isBuffer(payload)) {
      throw new RequestError('invalid_message', 'Expected a JSON text frame')
    }
    const data: unknown = JSON.parse(payload.toString('utf8'))
    if (!isCommand(data)) {
      throw new RequestError('invalid_message', 'Expected type and requestId')
    }
    requestId = data.requestId
    if (data.type === 'orders.list') {
      send(ws, { type: 'ack', requestId, orders: await listOrders(pool, actor) })
      return
    }
    if (data.type === 'shift.status' || data.type === 'shift.start' || data.type === 'shift.end') {
      if (data.type === 'shift.status') {
        send(ws, { type: 'ack', requestId, active: await shiftStatus(pool, actor) })
      } else {
        const active = data.type === 'shift.start'
        await changeShift(pool, actor, active)
        send(ws, { type: 'ack', requestId, active })
        refreshSessions()
      }
      return
    }
    const orderId = await changeOrder(pool, actor, data)
    send(ws, { type: 'ack', requestId, orderId })
    refreshSessions()
  } catch (error) {
    if (error instanceof SyntaxError) {
      error = new RequestError('invalid_json', 'Invalid JSON')
    }
    if (error instanceof RequestError) {
      send(ws, { type: 'error', requestId, code: error.code, message: error.message })
    } else {
      console.error('Request failed:', error instanceof Error ? error.message : error)
      send(ws, { type: 'error', requestId, code: 'internal_error', message: 'Request failed' })
    }
  }
}

function startDashboard(ws: WebSocket) {
  ws.on('error', () => ws.terminate())
  if (!dashboardKey) {
    ws.close(4403, 'Dashboard is not configured')
    return
  }
  const timeout = setTimeout(() => ws.terminate(), 5000)
  ws.once('close', () => clearTimeout(timeout))
  ws.once('message', (payload, binary) => {
    clearTimeout(timeout)
    const data = readDashboardMessage(payload, binary)
    if (data?.type !== 'dashboard.auth' || !dashboardAuthorized(data.token)) {
      ws.close(4401, 'Invalid dashboard token')
      return
    }
    startSession(ws, async () => ({ type: 'dashboard.snapshot', ...await dashboardSnapshot() }),
      async (command, isBinary) => {
        if (readDashboardMessage(command, isBinary)?.type !== 'dashboard.clear') {
          send(ws, { type: 'error', code: 'unknown_action', message: 'Unknown dashboard action' })
          return
        }
        try {
          await clearOrderHistory(pool)
          send(ws, { type: 'dashboard.cleared' })
          refreshSessions()
        } catch (error) {
          console.error('Dashboard clear failed:', error instanceof Error ? error.message : error)
          send(ws, { type: 'error', code: 'internal_error', message: 'Could not clear orders' })
        }
      })
  })
}

function readDashboardMessage(payload: RawData, binary: boolean) {
  if (binary || !Buffer.isBuffer(payload)) return undefined
  try {
    const data: unknown = JSON.parse(payload.toString('utf8'))
    if (isRecord(data)) return data
  } catch {
    return undefined
  }
}

function startSession(
  ws: WebSocket,
  snapshot: () => Promise<ServerMessage>,
  receiveMessage: (payload: RawData, binary: boolean) => Promise<void>,
  ready?: ServerMessage
) {
  let alive = true
  let pending = 0
  let commands = Promise.resolve()
  let refreshing = false
  let dirty = false
  const session: Session = {
    heartbeat() {
      if (!alive) return ws.terminate()
      alive = false
      ws.ping()
    },
    async refresh() {
      dirty = true
      if (refreshing) return
      refreshing = true
      try {
        while (dirty && ws.readyState === WebSocket.OPEN) {
          dirty = false
          send(ws, await snapshot())
        }
      } catch (error) {
        console.error('Snapshot failed:', error instanceof Error ? error.message : error)
        ws.close(1011, 'Order sync failed')
      } finally {
        refreshing = false
      }
    }
  }

  sessions.add(session)
  ws.on('pong', () => { alive = true })
  ws.on('error', error => console.error('WebSocket error:', error.message))
  ws.on('close', () => sessions.delete(session))
  ws.on('message', (payload, binary) => {
    if (pending >= 16) {
      ws.close(1008, 'Too many pending commands')
      return
    }
    pending += 1
    commands = commands.then(async () => {
      if (ws.readyState === WebSocket.OPEN) await receiveMessage(payload, binary)
    }).finally(() => { pending -= 1 })
  })
  if (ready) send(ws, ready)
  void session.refresh()
}

const heartbeat = setInterval(() => {
  for (const session of sessions) session.heartbeat()
}, 30000)
heartbeat.unref()

const host = process.env.HOST ?? '127.0.0.1'
const port = Number(process.env.PORT ?? 8080)
server.listen(port, host, () => {
  const address = server.address()
  if (address && typeof address === 'object') {
    console.log(`WebSocket listening on ${host}:${address.port}/ws`)
  }
})
