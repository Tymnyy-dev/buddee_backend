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

test('language worker limits its queue and waits for an abandoned job instead of killing it', async () => {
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
  // Воркер не завершается во время инференса, очередь ждёт его ответа.
  assert.equal(workers[0].terminated, false)
  assert.equal(workers.length, 1)
  assert.equal(workers[0].prompts.length, 1)
  workers[0].emit('message', { text: 'late answer for the cancelled job' })
  for (let i = 0; i < 4; i++) {
    assert.equal(workers[0].prompts[i + 1].prompt, String(i))
    workers[0].emit('message', { text: 'response ' + i })
    assert.equal(await waiting[i], 'response ' + i)
  }
  assert.equal(workers.length, 1)
})

test('language worker survives a generation error and reuses the loaded model', async () => {
  const workers = []
  const generate = createGenerator(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker
  }, 1000)
  const signal = new AbortController().signal
  const failed = assert.rejects(generate('first', signal), /недоступна/)
  workers[0].emit('message', { error: true })
  await failed
  const next = generate('second', signal)
  assert.equal(workers.length, 1)
  assert.equal(workers[0].terminated, false)
  workers[0].emit('message', { text: 'ok' })
  assert.equal(await next, 'ok')
})

test('a per-request timeout overrides the generator default', async () => {
  const worker = new FakeWorker()
  const generate = createGenerator(() => worker, 10_000)
  await assert.rejects(
    generate('slow', new AbortController().signal, [], 20),
    /Истекло/,
  )
})

test('language worker times out even when inference does not respond', async () => {
  const worker = new FakeWorker()
  const generate = createGenerator(() => worker, 20)
  await assert.rejects(generate('no response', new AbortController().signal), /Истекло/)
  assert.equal(worker.terminated, false)
})

test('a worker that exits is replaced for the next request', async () => {
  const workers = []
  const generate = createGenerator(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker
  }, 1000)
  const signal = new AbortController().signal
  const lost = assert.rejects(generate('first', signal), /недоступна/)
  workers[0].emit('exit', 1)
  await lost
  const next = generate('second', signal)
  assert.equal(workers.length, 2)
  workers[1].emit('message', { text: 'ok' })
  assert.equal(await next, 'ok')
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
  const asked = await infer(context, undefined, { text: 'Заканчиваю работу' }, ts, signal)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].payload.action, 'confirm')
  const { takeConfirmation } = await import('../dist/assistant/language/confirmation.js')
  const { runConfirmed } = await import('../dist/assistant/language/commands.js')
  const answer = takeConfirmation(context, 'да', ts)
  assert.equal(answer.kind, 'confirmed')
  const unauthorized = await runConfirmed(context, undefined, answer.call, ts)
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

test('feed evaluation reports each skip reason once per order', { skip: !process.env.DATABASE_URL }, async () => {
  const { AssistantContext } = await import('../dist/assistant/context.js')
  const { recommendations } = await import('../dist/assistant/evaluate.js')
  const context = new AssistantContext()
  context.active = true
  context.filters = { min_price: 500, max_pickup_m: null, excluded_zones: [] }
  const order = (id, price) => ({
    order_id: id, pickup_m: 0, to_zone: null, trip_distance_m: null,
    trip_duration_s: null, passenger_price: price, pickup_duration_s: null,
    created_ts: null,
  })
  const ts = '2026-01-01 10:00:00'
  const orders = [order(1, 100), order(2, 200)]
  const first = await recommendations(context, orders, ts)
  assert.equal(first.length, 1)
  assert.equal(first[0].type, 'orders_skipped')
  assert.equal(first[0].payload.items.length, 2)
  assert.deepEqual(await recommendations(context, orders, ts), [])
  const changed = await recommendations(context, [order(1, 100), order(3, 50)], ts)
  assert.deepEqual(changed[0].payload.items.map(item => item.order_id), [3])
})

test('parameter extraction understands compound Russian numerals', async () => {
  const { extractParameters } = await import('../dist/assistant/language/parameters.js')
  const ts = '2025-12-19 23:30:00'
  const price = text => extractParameters(text, ts, 'UTC').values.price_rub
  assert.equal(price('Не показывай заказы дешевле двести пятьдесят рублей'), 250)
  assert.equal(price('Хочу зарабатывать две тысячи рублей'), 2000)
  assert.equal(price('Цена две тысячи пятьсот рублей'), 2500)
  assert.equal(price('Цена сорок пять рублей'), 45)
  assert.equal(price('Цена пятьсот рублей'), 500)
  assert.equal(price('Цена пять три рубля'), undefined)
  assert.equal(extractParameters('Исключи зону двадцать три', ts, 'UTC').values.zone_id, 23)
  assert.equal(extractParameters('Подача не дальше 2км', ts, 'UTC').values.distance_m, 2000)
})

test('price and hourly income are read without a currency unit after a marker', async () => {
  const { extractParameters } = await import('../dist/assistant/language/parameters.js')
  const ts = '2025-12-19 23:30:00'
  const values = text => extractParameters(text, ts, 'UTC').values
  assert.equal(values('Не показывай заказы дешевле 300').price_rub, 300)
  assert.equal(values('Установи минимальную цену 400').price_rub, 400)
  assert.equal(values('Хочу зарабатывать 800 в час').income_rub, 800)
  assert.equal(values('Исключи зону 5').price_rub, undefined)
  assert.equal(values('Не дальше 2 км').price_rub, undefined)
})

test('confirmation dictionary classifies whole replies only', async () => {
  const { classifyReply } = await import('../dist/assistant/language/confirmation.js')
  for (const text of ['Да', 'да!', ' ДА. ', 'Подтверждаю', 'ага', 'Хорошо,']) assert.equal(classifyReply(text), 'yes', text)
  for (const text of ['Нет', 'не надо!', 'Отмена', 'стоп']) assert.equal(classifyReply(text), 'no', text)
  for (const text of ['да, но поставь 400', 'нет заказа 5', 'ставь 400', 'заканчиваю работу', '']) assert.equal(classifyReply(text), null, text)
})

test('pending confirmation is confirmed, declined, expired or cancelled by another phrase', async () => {
  const { AssistantContext } = await import('../dist/assistant/context.js')
  const { requestConfirmation, takeConfirmation } = await import('../dist/assistant/language/confirmation.js')
  const ts = '2025-12-19 23:30:00'
  const context = new AssistantContext()
  assert.deepEqual(takeConfirmation(context, 'да', ts), { kind: 'none' })

  requestConfirmation(context, 'end_shift', {}, ts)
  assert.deepEqual(takeConfirmation(context, 'да', '2025-12-19 23:30:10'), {
    kind: 'confirmed', call: { name: 'end_shift', args: {} },
  })
  assert.equal(context.pendingConfirmation, null)

  requestConfirmation(context, 'end_shift', {}, ts)
  assert.deepEqual(takeConfirmation(context, 'Нет', ts), { kind: 'declined' })

  requestConfirmation(context, 'end_shift', {}, ts)
  assert.deepEqual(takeConfirmation(context, 'да', '2025-12-19 23:30:30'), { kind: 'expired' })

  requestConfirmation(context, 'end_shift', {}, ts)
  assert.deepEqual(takeConfirmation(context, 'ставь 400', ts), { kind: 'none' })
  assert.deepEqual(takeConfirmation(context, 'да', ts), { kind: 'none' })

  requestConfirmation(context, 'end_shift', {}, ts)
  context.reset()
  assert.deepEqual(takeConfirmation(context, 'да', ts), { kind: 'none' })
})

test('compound filter commands are split only when every part is complete', async () => {
  const { planCompound } = await import('../dist/assistant/language/compound.js')
  const ts = '2025-12-19 23:30:00'
  const plan = text => planCompound(text, ts, 'UTC')
  assert.deepEqual(plan('Не показывай заказы дешевле 300 и подачу не дальше двух километров'), [
    { name: 'set_minimum_order_price', args: { price_rub: 300 } },
    { name: 'set_max_pickup_distance', args: { distance_m: 2000 } },
  ])
  assert.deepEqual(plan('Исключи зону 5 и зону 8'), [
    { name: 'exclude_area', args: { zone_id: 5 } },
    { name: 'exclude_area', args: { zone_id: 8 } },
  ])
  assert.deepEqual(plan('Исключи зону 5 и 8'), [
    { name: 'exclude_area', args: { zone_id: 5 } },
    { name: 'exclude_area', args: { zone_id: 8 } },
  ])
  assert.deepEqual(plan('Сбрось фильтры и поставь минимальную цену 400'), [
    { name: 'reset_filters', args: {} },
    { name: 'set_minimum_order_price', args: { price_rub: 400 } },
  ])
  assert.deepEqual(plan('Хочу зарабатывать 800 в час, не показывай заказы дешевле 300'), [
    { name: 'set_target_hourly_income', args: { income_rub: 800 } },
    { name: 'set_minimum_order_price', args: { price_rub: 300 } },
  ])
  for (const text of [
    'Не показывай заказы дешевле 300',
    'Не показывай заказы дешевле 300 и заверши смену',
    'Не показывай заказы дешевле 300 или 500 рублей',
    'Если спрос упадёт, исключи зону 5 и зону 8',
    'Сколько стоит поездка за 300 рублей и сколько заработал сегодня',
    'Установи минимум 300 и минимум 500',
    'Не показывай заказы дешевле 300 и что-нибудь ещё',
    'Где лучше работать в зоне 3 и зоне 5?',
    'Покажи спрос в зоне 5 и зоне 6',
  ]) assert.equal(plan(text), null, text)
})
