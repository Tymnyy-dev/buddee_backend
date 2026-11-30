import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createGenerator } from '../dist/assistant/language/inference.js'

class FakeWorker extends EventEmitter {
  prompts = []
  terminated = false

  postMessage(prompt) { this.prompts.push(prompt) }
  unref() {}
  async terminate() { this.terminated = true }
}

test('language worker limits its queue and restarts after cancellation', async () => {
  const workers = []
  const generate = createGenerator(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker
  }, 1000)
  const active = new AbortController()
  const queued = new AbortController()
  const first = generate('first', active.signal)
  const waiting = Array.from({ length: 4 }, (_, i) => generate(String(i), queued.signal))
  const cancelled = assert.rejects(first, /отменён/)
  await assert.rejects(generate('overflow', queued.signal), /занята/)
  assert.deepEqual(workers[0].prompts, ['first'])
  active.abort()
  await cancelled
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(workers[0].terminated, true)
  for (let i = 0; i < 4; i++) {
    assert.equal(workers[1].prompts[i], String(i))
    workers[1].emit('message', { text: 'response ' + i })
    assert.equal(await waiting[i], 'response ' + i)
  }
})

test('language worker times out even when inference does not respond', async () => {
  const worker = new FakeWorker()
  const generate = createGenerator(() => worker, 20)
  await assert.rejects(generate('no response', new AbortController().signal), /Истекло/)
  assert.equal(worker.terminated, true)
})

test('Russian language lookup and validated execution', { skip: !process.env.DATABASE_URL }, async t => {
  const { AssistantContext } = await import('../dist/assistant/context.js')
  const { createLanguageHandler, selectCandidates } = await import('../dist/assistant/language/commands.js')
  const { pool } = await import('../dist/server/database.js')
  t.after(() => pool.end())
  const ts = '2025-12-19 23:30:00'
  const context = new AssistantContext()
  context.active = true
  let modelOutput = {}
  const infer = createLanguageHandler(async prompt => {
    assert.match(prompt, /Фраза водителя/)
    return typeof modelOutput === 'string' ? modelOutput : JSON.stringify(modelOutput)
  })
  const signal = new AbortController().signal
  for (const [text, name] of [
    ['Где сегодня больше заказов?', 'get_best_demand_zones'],
    ['Сколько я заработал сегодня?', 'get_today_income'],
    ['Стоит ли брать этот заказ?', 'evaluate_order'],
    ['Какую ставку поставить?', 'get_recommended_price'],
    ['Покажи подачу не дальше двух километров', 'set_max_pickup_distance']
  ]) assert.ok(selectCandidates(text).some(item => item.tool.name === name), text)

  modelOutput = { name: 'set_max_pickup_distance', arguments: { distance_m: 2000 } }
  await infer(context, undefined, { text: 'Показывай подачу не дальше двух километров' }, ts, signal)
  assert.equal(context.filters.max_pickup_m, 2000)

  modelOutput = { name: 'exclude_area', arguments: { zone_id: 17 } }
  const rejected = await infer(context, undefined, { text: 'Исключи зону 7' }, ts, signal)
  assert.deepEqual(context.filters.excluded_zones, [])
  assert.match(rejected[0].payload.text, /номер зоны/)

  modelOutput = { name: 'get_area_demand', arguments: {} }
  const incomplete = await infer(context, undefined, { text: 'Много ли заказов в зоне?' }, ts, signal)
  assert.match(incomplete[0].payload.text, /номер зоны/)

  modelOutput = { name: 'end_shift', arguments: {} }
  const unauthorized = await infer(context, undefined, { text: 'Заканчиваю работу' }, ts, signal)
  assert.equal(unauthorized[0].payload.status, 'unauthorized')

  modelOutput = '{"name":"set_minimum_order_price","arguments":{"price_rub":"300"}}}'
  const cleaned = await infer(context, undefined, { text: 'Пожалуйста, не показывай мне заказы дешевле 300 рублей' }, ts, signal)
  assert.equal(cleaned[0].payload.status, 'ok')
  assert.equal(context.filters.min_price, 300)

  modelOutput = [{ name: 'end_shift', arguments: {} }, { name: 'start_shift', arguments: {} }]
  const ambiguous = await infer(context, undefined, { text: 'Начинаю смену или завершаю работу?' }, ts, signal)
  assert.equal(ambiguous[0].type, 'assistant_message')
})
