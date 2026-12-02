import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test, { after } from 'node:test'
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
  assert.equal(workers[0].prompts[0].prompt, 'first')
  active.abort()
  await cancelled
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(workers[0].terminated, true)
  for (let i = 0; i < 4; i++) {
    assert.equal(workers[1].prompts[i].prompt, String(i))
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

test('Russian language lookup and validated execution', { skip: !process.env.DATABASE_URL }, async () => {
  const { AssistantContext } = await import('../dist/assistant/context.js')
  const { createLanguageHandler, selectCandidates } = await import('../dist/assistant/language/commands.js')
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

  modelOutput = { name: 'set_max_pickup_distance' }
  await infer(context, undefined, { text: 'Показывай подачу не дальше двух километров' }, ts, signal)
  assert.equal(context.filters.max_pickup_m, 2000)

  modelOutput = { name: 'exclude_area' }
  const rejected = await infer(context, undefined, { text: 'Исключи этот район' }, ts, signal)
  assert.deepEqual(context.filters.excluded_zones, [])
  assert.match(rejected[0].payload.text, /номер зоны/)

  modelOutput = { name: 'get_area_demand' }
  const incomplete = await infer(context, undefined, { text: 'Много ли заказов в зоне?' }, ts, signal)
  assert.match(incomplete[0].payload.text, /номер зоны/)

  modelOutput = { name: 'end_shift' }
  const unauthorized = await infer(context, undefined, { text: 'Заканчиваю работу' }, ts, signal)
  assert.equal(unauthorized[0].payload.status, 'unauthorized')

  modelOutput = '{"name":"set_minimum_order_price"}'
  const cleaned = await infer(context, undefined, { text: 'Пожалуйста, не показывай мне заказы дешевле 300 рублей' }, ts, signal)
  assert.equal(cleaned[0].payload.status, 'ok')
  const { callLlmTool } = await import('../dist/assistant/llm-tools.js')
  const [direct] = await callLlmTool(context, undefined, {
    name: 'set_minimum_order_price', arguments: { price_rub: 300 }
  }, ts)
  assert.match(direct.payload.message, /Минимальная цена заказа — 300 ₽/i)
  assert.equal(cleaned[0].payload.message, direct.payload.message)
  assert.equal(cleaned.find(frame => frame.type === 'assistant_message').payload.text, direct.payload.message)
  assert.equal(context.filters.min_price, 300)

  modelOutput = [{ name: 'end_shift', arguments: {} }, { name: 'start_shift', arguments: {} }]
  const ambiguous = await infer(context, undefined, { text: 'Начинаю смену или завершаю работу?' }, ts, signal)
  assert.equal(ambiguous[0].type, 'assistant_message')
})

test('Russian examples cover every tool and keep neighboring intents distinct',
  { skip: !process.env.DATABASE_URL }, async () => {
    const { llmToolCatalog } = await import('../dist/assistant/llm-tools.js')
    const { russianExamples } = await import('../dist/assistant/language/examples.js')
    const { createLanguageHandler, selectCandidates } = await import('../dist/assistant/language/commands.js')
    const { AssistantContext } = await import('../dist/assistant/context.js')
    assert.deepEqual(Object.keys(russianExamples).sort(), llmToolCatalog.map(tool => tool.name).sort())
    for (const examples of Object.values(russianExamples)) {
      assert.ok(examples.length >= 3 && examples.length <= 5)
      assert.equal(new Set(examples).size, examples.length)
    }

    for (const [phrase, name] of [
      ['Почём обычно обходятся похожие поездки?', 'get_market_price'],
      ['Подбери лучшую ставку на заказ 54', 'get_recommended_price'],
      ['Сколько осталось до цели в 7000 рублей?', 'get_daily_goal_progress'],
      ['Есть смысл ещё поработать или заканчивать смену?', 'get_shift_end_recommendation'],
      ['Подскажи, во сколько лучше сделать паузу сегодня', 'get_best_break_time'],
      ['Сколько ехать между зонами 7 и 12?', 'get_zone_accessibility']
    ]) {
      const candidates = selectCandidates(phrase)
      assert.ok(candidates.length <= 5)
      assert.ok(candidates.some(candidate => candidate.tool.name === name), phrase)
    }

    for (const [phrase, name] of [
      ['Подбери лучшую ставку на заказ 54', 'get_recommended_price'],
      ['Сколько осталось до цели в 7000 рублей?', 'get_daily_goal_progress'],
      ['Пожалуйста, ограничь подачу до 1500 метров.', 'set_max_pickup_distance']
    ]) {
      assert.deepEqual(selectCandidates(phrase).map(candidate => candidate.tool.name), [name])
    }
    assert.deepEqual(selectCandidates('Подскажи, где сейчас больше всего заказов?')
      .map(candidate => candidate.tool.name), ['get_best_demand_zones', 'get_low_demand_zones'])
    assert.equal(selectCandidates('Есть смысл ещё поработать или заканчивать смену?').length, 5)
    assert.equal(selectCandidates('заказы').length, 5)
    let calls = 0
    const decline = createLanguageHandler(async (_prompt, _signal, allowed) => {
      calls++
      assert.deepEqual(allowed, ['set_max_pickup_distance'])
      return '{"name":"clarify"}'
    })
    const declinedContext = new AssistantContext()
    declinedContext.active = true
    const declined = await decline(declinedContext, undefined, { text: 'Пожалуйста, ограничь подачу до 1500 метров.' },
      '2025-12-19 23:30:00', new AbortController().signal)
    assert.equal(calls, 1)
    assert.equal(declined[0].type, 'assistant_message')
    assert.equal(declinedContext.filters.max_pickup_m, null)

    const choice = { name: 'exclude_area' }
    const infer = createLanguageHandler(async (prompt, _signal, allowed) => {
      assert.match(prompt, /пример:/)
      assert.ok(allowed.includes('exclude_area'))
      return JSON.stringify(choice)
    })
    const context = new AssistantContext()
    context.active = true
    const signal = new AbortController().signal
    const ts = '2025-12-19 23:30:00'
    const wrongZone = await infer(context, undefined, { text: 'Убери из рекомендаций этот район' }, ts, signal)
    assert.match(wrongZone[0].payload.text, /номер зоны/)
    assert.deepEqual(context.filters.excluded_zones, [])

    const question = await infer(context, undefined, { text: 'Можно ли исключить зону 18?' }, ts, signal)
    assert.equal(question[0].type, 'assistant_message')
    assert.deepEqual(context.filters.excluded_zones, [])
  })

test('arguments are extracted by unit and scope, with conflicts flagged', async () => {
  const { extractParameters } = await import('../dist/assistant/language/parameters.js')
  const ts = '2025-12-19 23:30:00'
  const read = (text, tz) => extractParameters(text, ts, tz)
  const route = read('Из зоны 3 в зону 5 на скорости 30 км/ч').values
  assert.equal(route.from_zone_id, 3)
  assert.equal(route.to_zone_id, 5)
  assert.equal(route.speed_kmh, 30)
  assert.equal(route.distance_m, undefined)
  const arrival = read('Что будет через полчаса в зоне 12?').values
  assert.equal(arrival.arrival_in_minutes, 30)
  assert.equal(arrival.zone_id, 12)
  assert.equal(read('Ограничь подачу до двух километров').values.distance_m, 2000)
  assert.equal(read('Ограничь подачу до 1,5 км').values.distance_m, 1500)
  assert.equal(read('Ограничь подачу до -500 метров').values.distance_m, undefined)
  assert.equal(read('Сколько осталось до цели в 7 000 рублей?').values.goal_rub, 7000)
  assert.equal(read('Посчитай заказ №42 за 650 рублей').values.order_id, 42)
  assert.equal(read('Сколько заказов завтра?').values.date, '2025-12-20')
  assert.equal(read('Сколько я заработал по Europe/Moscow?', 'Asia/Tokyo').values.time_zone, 'Europe/Moscow')
  assert.ok(read('Исключи зону 3 или 8').ambiguous.has('zone_id'))
})

after(async () => {
  if (process.env.DATABASE_URL) {
    const { pool } = await import('../dist/server/database.js')
    await pool.end()
  }
})
