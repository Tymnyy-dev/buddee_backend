import assert from 'node:assert/strict'
import test from 'node:test'

process.env.SERVICE_TOKEN = 'service_token_for_tests_0123456789'
process.env.APP_ACTORS = JSON.stringify([
  { id: 'driver-1', role: 'driver', token: 'driver_one_token_for_tests_0123456789' },
])

const { serviceAuthorized, authenticate } = await import('../dist/server/auth.js')
const { checkOwnDriverId, parseDriverId, serviceActor } = await import('../dist/assistant/driver-id.js')
const { SessionPool } = await import('../dist/assistant/session-pool.js')

test('service token is accepted only as a bearer header', () => {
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
