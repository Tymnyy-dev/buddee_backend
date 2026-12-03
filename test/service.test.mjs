import assert from 'node:assert/strict'
import test from 'node:test'

process.env.SERVICE_TOKEN = 'service_token_for_tests_0123456789'
process.env.APP_ACTORS = JSON.stringify([
  { id: 'driver-1', role: 'driver', token: 'driver_one_token_for_tests_0123456789' },
])

const { serviceAuthorized, authenticate } = await import('../dist/server/auth.js')
const { checkOwnDriverId, parseDriverId, serviceActor } = await import('../dist/assistant/driver-id.js')
const { SessionPool } = await import('../dist/assistant/session-pool.js')

test('service token requires the Bearer format', () => {
  assert.equal(serviceAuthorized('Bearer service_token_for_tests_0123456789'), true)
  assert.equal(serviceAuthorized('bearer service_token_for_tests_0123456789'), true)
  assert.equal(serviceAuthorized('Bearer service_token_for_tests_012345678'), false)
  assert.equal(serviceAuthorized('Bearer driver_one_token_for_tests_0123456789'), false)
  assert.equal(serviceAuthorized('service_token_for_tests_0123456789'), false)
  assert.equal(serviceAuthorized(undefined), false)
  // Сервисный токен не превращается в водителя и наоборот.
  assert.equal(authenticate('Bearer service_token_for_tests_0123456789'), undefined)
  assert.equal(authenticate('Bearer driver_one_token_for_tests_0123456789')?.id, 'driver-1')
})

test('driver ids are validated and mapped to actors', () => {
  assert.equal(parseDriverId('  42  '), '42')
  assert.equal(parseDriverId('x'.repeat(80)), 'x'.repeat(80))
  for (const bad of [undefined, null, 5, '', '   ', 'x'.repeat(81), 'a\nb', 'a\x00b', {}]) {
    assert.throws(() => parseDriverId(bad), /driver_id/)
  }
  assert.deepEqual(serviceActor('42'), { id: '42', role: 'driver' })
  assert.deepEqual(serviceActor('replay-driver-7'), { id: 'replay-driver-7', role: 'driver', historical: true })
  const own = { id: 'driver-1', role: 'driver' }
  checkOwnDriverId(undefined, own)
  checkOwnDriverId('driver-1', own)
  assert.throws(() => checkOwnDriverId('driver-2', own), /не совпадает/)
  assert.throws(() => checkOwnDriverId('driver-1', undefined), /не совпадает/)
})

class Fake {
  closed = false
  constructor(id) { this.id = id }
  close() { this.closed = true }
}

test('session pool keeps one session per driver and evicts the least recently used', () => {
  const evicted = []
  const pool = new SessionPool(id => new Fake(id), 3, id => evicted.push(id))
  const a = pool.get('a')
  assert.equal(pool.get('a'), a)
  pool.get('b')
  pool.get('c')
  pool.get('a') // a стал самым свежим
  pool.get('d') // вытесняет b
  assert.deepEqual(evicted, ['b'])
  assert.equal(pool.size, 3)
  assert.equal(a.closed, false)
  assert.notEqual(pool.get('b'), undefined)
  assert.deepEqual(evicted, ['b', 'c'])
  pool.closeAll()
  assert.equal(pool.size, 0)
  assert.equal(a.closed, true)
})

test('session pool runs a driver\'s commands in order without blocking other drivers', async () => {
  const pool = new SessionPool(id => new Fake(id))
  const log = []
  let releaseA
  const slow = pool.run('a', () => new Promise(resolve => { releaseA = () => { log.push('a1'); resolve() } }))
  const second = pool.run('a', async () => { log.push('a2') })
  await pool.run('b', async () => { log.push('b1') })
  assert.deepEqual(log, ['b1']) // b не ждёт медленную команду a
  releaseA()
  await slow
  await second
  assert.deepEqual(log, ['b1', 'a1', 'a2'])
})

const databaseUrl = process.env.SERVICE_TEST_DATABASE_URL

test('browser service authentication on /ws/shift preserves per-message driver IDs', { skip: !databaseUrl, timeout: 15000 }, async t => {
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const { createInterface } = await import('node:readline')
  const { WebSocket } = await import('ws')
  const origin = 'http://localhost:5173'
  const serviceToken = process.env.SERVICE_TOKEN
  const driverToken = JSON.parse(process.env.APP_ACTORS)[0].token
  const protocols = token => ['buddee.driver.v1', 'bearer.' + token]
  const server = spawn(process.execPath, ['dist/server.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DATABASE_URL: databaseUrl, DRIVEE_ALLOWED_ORIGINS: origin },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(() => server.kill())
  const lines = createInterface({ input: server.stdout })
  const port = await Promise.race([
    (async () => {
      for await (const line of lines) {
        const match = /^WebSocket listening on 127\.0\.0\.1:(\d+)\/ws$/.exec(line)
        if (match) return match[1]
      }
      throw new Error('Server stopped before listening')
    })(),
    once(server, 'exit').then(([code]) => { throw new Error('Server exited with code ' + code) }),
  ])
  const connect = (path, offered, options) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + path, offered, options)
    t.after(() => ws.terminate())
    return ws
  }
  const open = ws => once(ws, 'open', { signal: AbortSignal.timeout(5000) })
  const rejection = async (path, offered, options, status) => {
    await assert.rejects(open(connect(path, offered, options)), { message: 'Unexpected server response: ' + status })
  }
  const browser = connect('/ws/shift', protocols(serviceToken), { origin })
  await open(browser)
  assert.equal(browser.protocol, 'buddee.driver.v1')

  async function send(ws, eventId, driverId) {
    const reply = once(ws, 'message', { signal: AbortSignal.timeout(5000) })
    ws.send(JSON.stringify({ type: 'llm_tools_list', event_id: eventId, ts: '2025-12-19 23:30:00', driver_id: driverId }))
    return JSON.parse((await reply)[0])
  }
  for (const id of ['driver-1', 'driver-2']) {
    const reply = await send(browser, 'same-event', id)
    assert.equal(reply.type, 'llm_tools')
    assert.equal(reply.driver_id, id)
  }
  assert.equal((await send(browser, 'missing-driver')).payload.code, 'invalid_message')
  assert.equal((await send(browser, 'invalid-driver', ' ')).payload.code, 'invalid_message')

  await rejection('/ws/shift', protocols(serviceToken), {}, 403)
  await rejection('/ws/shift', protocols(serviceToken), { origin: 'http://localhost:3000' }, 403)
  await rejection('/ws/shift', protocols('wrong'), { origin }, 401)
  await rejection('/ws/shift', ['buddee.driver.v1'], { origin }, 401)
  await rejection('/ws', protocols(serviceToken), { origin }, 401)

  const driver = connect('/ws/shift', protocols(driverToken), { origin })
  await open(driver)
  assert.equal((await send(driver, 'driver-event')).type, 'llm_tools')

  const native = connect('/ws/shift', [], { headers: { Authorization: 'Bearer ' + serviceToken } })
  await open(native)
  assert.equal((await send(native, 'native-event', 'driver-2')).driver_id, 'driver-2')
})
