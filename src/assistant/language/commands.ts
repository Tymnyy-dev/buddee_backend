import type { Actor } from '../../domain/request.js'
import type { AssistantContext, WireReply } from '../context.js'
import { commandText } from '../commands/driver-utterance.js'
import { isControlMutation } from '../control.js'
import { callLlmTool, llmToolCatalog } from '../llm-tools.js'
import { generate, InferenceError } from './inference.js'
import type { Generate } from './inference.js'

const phrases: Record<string, string[]> = {
  get_best_demand_zones: ['Где сейчас больше всего заказов?', 'Куда сейчас лучше поехать?'],
  get_demand_forecast: ['Где будет спрос через час?', 'Где через 30 минут будет больше заказов?'],
  get_area_demand: ['Много ли заказов в зоне 5?', 'Какой спрос в зоне 12?'],
  compare_areas: ['Где лучше работать в зоне 3 или 5?', 'Сравни спрос двух зон'],
  get_best_shift_time: ['Во сколько завтра лучше выйти на смену?'],
  get_destination_score: ['Стоит ли ехать в этот район?'],
  get_recommended_price: ['Какую цену поставить?', 'Какую цену предложить за заказ 123?', 'Какую ставку поставить?'],
  get_minimum_price: ['Меньше какой цены не стоит ехать?'],
  get_today_income: ['Сколько я сегодня заработал?', 'Какая у меня сегодня выручка?', 'Мой заработок за сегодня'],
  evaluate_order: ['Выгоден ли этот заказ?', 'Стоит ли брать этот заказ?'],
  get_shift_end_recommendation: ['Заканчивать смену или ещё поработать?', 'Пора домой?'],
  set_minimum_order_price: ['Не показывай заказы дешевле 300 рублей', 'Установи минимальную цену 400 рублей'],
  set_max_pickup_distance: ['Показывай подачу не дальше двух километров', 'Установи максимальную подачу 2 км'],
  set_target_hourly_income: ['Хочу зарабатывать 800 рублей в час', 'Установи целевой доход 500 рублей в час'],
  exclude_area: ['Исключи зону 5', 'Не предлагай заказы в зону 5'],
  start_shift: ['Начинаю смену', 'Начни смену', 'Открой смену'],
  end_shift: ['Заканчиваю работу', 'Заверши смену', 'Закрой смену'],
  show_demand_heatmap: ['Покажи карту спроса', 'Открой тепловую карту'],
  show_profitable_zones: ['Покажи выгодные районы', 'Покажи перспективные зоны']
}

const stopWords = new Set('а в во для до за и из или к как ли на о от по про с у я мне мой моя мою это этот пожалуйста'.split(' '))
const normalize = (text: string) => text.toLowerCase().replaceAll('ё', 'е')
function tokens(text: string) {
  return normalize(text).match(/[а-яa-z]+/g)?.filter(word => !stopWords.has(word)).map(word =>
    word.length >= 5 ? word.slice(0, 4) : word) ?? []
}

type Entry = (typeof llmToolCatalog)[number]
const index = llmToolCatalog.map(tool => {
  const samples = [tool.description, ...(phrases[tool.name] ?? [])]
  return { tool, aliases: phrases[tool.name] ?? [], samples: samples.map(text => new Set(tokens(text))) }
})
const occurrences = new Map<string, number>()
for (const { samples } of index) {
  for (const word of new Set(samples.flatMap(sample => [...sample]))) {
    occurrences.set(word, (occurrences.get(word) ?? 0) + 1)
  }
}
const weight = (word: string) => 1 + Math.log((index.length + 1) / ((occurrences.get(word) ?? 0) + 1))

const literal = (text: string) => normalize(text).replace(/[^а-яa-z0-9/]+/g, ' ').trim()

export function selectCandidates(text: string) {
  const exact = index.filter(item => item.aliases.some(alias => literal(alias) === literal(text)))
  if (exact.length === 1) return exact
  const query = new Set(tokens(text))
  return index.map(item => ({
    ...item, score: Math.max(...item.samples.map(sample => {
      const match = [...query].filter(word => sample.has(word)).reduce((sum, word) => sum + weight(word), 0)
      return match / Math.sqrt(sample.size || 1)
    }))
  })).filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, 5)
}

const writeIntent: Record<string, RegExp> = {
  start_shift: /(?:начни|начинаю|открой|открываю|запусти|стартую)[^.?!]*(?:смену|работу)/,
  end_shift: /(?:заверши|завершаю|закрой|закрываю|заканчиваю|закончи|останови)[^.?!]*(?:смену|работу)/,
  set_minimum_order_price: /(?:не показывай|не предлагай|установи|поставь|зад[а-я]*|фильтруй)[^.?!]*(?:цен[ауые]|дешевле|заказ[а-я]*)/,
  set_max_pickup_distance: /(?:показывай|установи|ограничь|поставь|не предлагай)[^.?!]*(?:подач[а-я]*|км|километр)/,
  set_target_hourly_income: /(?:хочу зарабатывать|установи|поставь|зад[а-я]*)[^.?!]*(?:в час|цел[а-я]* доход)/,
  exclude_area: /(?:исключи|убери|не предлагай)[^.?!]*(?:зон[а-я]*|район[а-я]*)/
}
const smallNumbers: Record<string, number> = {
  один: 1, одного: 1, два: 2, двух: 2, три: 3, трех: 3, четыре: 4, четырех: 4,
  пять: 5, пяти: 5, шесть: 6, семи: 7, семь: 7, восемь: 8, девять: 9, десять: 10
}

function canWrite(name: string, phrase: string, args: Record<string, unknown>) {
  const text = normalize(phrase)
  if (!writeIntent[name]?.test(text) || /(?:,|[.!]|\sи\s)\s*(?:начни|начинаю|заверши|законч[иа]|закрой|установи|выстави|исключи|показывай|не предлагай)|\?|\bif\b|(?:^|\s)(?:если|можно ли|надо ли|не (?:нач|закр|заверш|устанав|исключ))[а-я\s]/.test(text)) return false
  if (name === 'start_shift' || name === 'end_shift') return true
  const value = Object.values(args)[0]
  if (typeof value !== 'number') return false
  const spaced = text.replace(/(\d)[ \u00a0](?=\d{3}(?:\D|$))/g, '$1')
  const numbers = [...(spaced.match(/\d+(?:[.,]\d+)?/g) ?? []).map(item => Number(item.replace(',', '.'))),
    ...(text.match(/[а-я]+/g) ?? []).flatMap(word => Object.hasOwn(smallNumbers, word) ? [smallNumbers[word]!] : [])]
  return numbers.includes(value) || (name === 'set_max_pickup_distance' &&
    /км|километр/.test(text) && numbers.some(number => number * 1000 === value))
}

function parseChoice(text: string): Record<string, unknown> | null {
  const body = text.trim().replace(/^<think>\s*<\/think>\s*/, '').replace(/}\.$/, '}')
    .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1')
  // Some Qwen outputs repeat the final closing brace. Never accept a
  // second object, an array of calls, or arbitrary trailing content.
  for (const candidate of [body, body.endsWith('}}}') ? body.slice(0, -1) : body]) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      return isObject(parsed) ? parsed : null
    } catch {
      continue
    }
  }
  return null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const clarification = 'Уточните запрос. Укажите номер зоны или заказа, если он нужен для ответа.'
const fieldNames: Record<string, string> = {
  zone_id: 'номер зоны', from_zone_id: 'номер текущей зоны', to_zone_id: 'номер зоны назначения',
  zone_a_id: 'номер первой зоны', zone_b_id: 'номер второй зоны', time_zone: 'часовой пояс, например Europe/Moscow',
  goal_rub: 'дневную цель в рублях', arrival_in_minutes: 'время до прибытия в минутах',
  price_rub: 'цену в рублях', distance_m: 'дистанцию', income_rub: 'целевой доход в час'
}

function promptFor(text: string, candidates: { tool: Entry; aliases: string[] }[], ts: string, timeZone: string | null) {
  const day = ts.slice(0, 10)
  const next = new Date(Date.parse(day + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10)
  const catalog = candidates.map(({ tool }) => [
    tool.name, tool.description, Object.keys(tool.parameters.properties).join(', ') || 'нет аргументов',
    tool.parameters.required.join(', ') || 'нет обязательных'
  ].join(' | ')).join('\n')
  return [
    'Выбери одну функцию из списка. Формат ответа: {"name":"название функции из списка","arguments":{}}.',
    'В arguments используй только аргументы выбранной функции. Бери значения из фразы. Не придумывай ID, дату или цену. Если поля неизвестны, оставь их отсутствующими. Километры переводи в метры для distance_m.',
    'Если подходящей функции нет или запрос неоднозначен, верни {"clarify":true}.',
    `Дата симулятора ${day}, завтра ${next}. Часовой пояс клиента: ${timeZone ?? 'не указан'}.`,
    'Функции (имя | описание | аргументы | обязательные аргументы):', catalog,
    'Фраза водителя: ' + JSON.stringify(text),
    'Ответ только одним JSON-объектом:'
  ].join('\n')
}

function presentNumber(text: string, value: unknown) {
  if (typeof value !== 'number') return false
  const literalNumbers = normalize(text).replace(/(\d)[ \u00a0](?=\d{3}(?:\D|$))/g, '$1').match(/\d+/g) ?? []
  return literalNumbers.some(number => Number(number) === value)
}

// Exact catalog examples are unambiguous. Fill only values that can be read
// directly from such a phrase.
function exactArguments(name: string, text: string, ts: string): Record<string, unknown> {
  const normalized = normalize(text)
  const value = normalized.match(/\d+(?:[.,]\d+)?/)?.[0]
  const digits = value === undefined ? undefined : Number(value.replace(',', '.'))
  const spelled = (normalized.match(/[а-я]+/g) ?? [])
    .find(word => Object.hasOwn(smallNumbers, word))
  const number = digits ?? (spelled === undefined ? undefined : smallNumbers[spelled])
  if (name === 'get_best_shift_time' && /завтра/.test(normalized)) {
    return { date: new Date(Date.parse(ts.slice(0, 10) + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10) }
  }
  if (name === 'get_demand_forecast') return { minutes_ahead: number ?? 60 }
  if (name === 'compare_areas') {
    const [first, second] = (normalized.match(/\d+/g) ?? []).map(Number)
    return first === undefined || second === undefined ? {} : { zone_a_id: first, zone_b_id: second }
  }
  if (number === undefined) return {}
  switch (name) {
    case 'get_area_demand':
    case 'exclude_area': return { zone_id: number }
    case 'get_recommended_price': return { order_id: number }
    case 'set_minimum_order_price': return { price_rub: number }
    case 'set_target_hourly_income': return { income_rub: number }
    case 'set_max_pickup_distance': return { distance_m: /км|километр/.test(normalized) ? number * 1000 : number }
    default: return {}
  }
}

const statuses: Record<string, string> = {
  insufficient_data: 'Для ответа пока недостаточно данных.',
  invalid_arguments: clarification,
  unknown_zone: 'Зона не найдена. Проверьте её номер.',
  order_unavailable: 'Этот заказ недоступен. Укажите номер доступного заказа.',
  order_ambiguous: 'Уточните номер заказа.',
  shift_required: 'Сначала начните смену или задайте контекст заказа.',
  unauthorized: 'Для этого запроса нужен авторизованный водитель.',
  forbidden: 'Для этого водителя действие недоступно.',
  driver_busy: 'Сначала завершите назначенный заказ.'
}
const metrics: Record<string, string> = {
  gross_earnings_rub: 'Выручка', average_order_price_rub: 'Средний чек', recommended_price_rub: 'Рекомендуемая цена',
  market_price_rub: 'Рыночная цена', minimum_target_price_rub: 'Минимальная целевая цена',
  net_income_rub: 'Чистый доход', net_hourly_income_rub: 'Чистый доход в час',
  gross_income_per_hour_rub: 'Выручка в час', remaining_rub: 'До цели осталось',
  pickup_cost_rub: 'Стоимость подачи', estimated_cost_rub: 'Расходы на переезд'
}
const currency = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' })

export function answerFromResult(frame: WireReply | undefined) {
  const payload = frame?.payload
  if (!isObject(payload)) return clarification
  if (typeof payload.message === 'string') return payload.message
  if (payload.status !== 'ok') return statuses[String(payload.status)] ?? clarification
  if (!isObject(payload.data)) return 'Функция выполнена.'
  const data = payload.data
  if (typeof data.active === 'boolean') return data.active ? 'Смена начата.' : 'Смена завершена.'
  const values = Object.entries(metrics).flatMap(([key, label]) =>
    typeof data[key] === 'number' ? [label + ' — ' + currency.format(data[key])] : [])
  if (values.length) return values.slice(0, 3).join('. ') + '.'
  if (isObject(data.filters)) return 'Фильтры обновлены.'
  if (typeof data.target_hourly_income_rub === 'number') return 'Целевой доход в час — ' + currency.format(data.target_hourly_income_rub) + '.'
  if (typeof data.estimated_minutes === 'number') return `Примерное время в пути — ${data.estimated_minutes} мин.`
  if (typeof data.winner_zone_id === 'number') return `Выше спрос в зоне ${data.winner_zone_id}.`
  if (data.tie === true) return 'Прогноз спроса в зонах одинаковый.'
  const zones = Array.isArray(data.zones) ? data.zones.filter(isObject) :
    isObject(data.zone) ? [data.zone] : Array.isArray(data.destinations) ? data.destinations.filter(isObject) : []
  if (zones.length) {
    const names = zones.slice(0, 5).map(zone => {
      const count = zone.expected_orders ?? zone.expected_dropoffs
      return typeof count === 'number' ? `${zone.zone_id} (≈ ${Math.round(count * 10) / 10})` : String(zone.zone_id)
    })
    return 'Зоны по прогнозу: ' + names.join(', ') + '.'
  }
  if (typeof data.starts_at === 'string') return 'Начало интервала по часам симулятора — ' + data.starts_at.replace('T', ' ').slice(0, 16) + '.'
  return 'Функция выполнена. Подробности есть в результате.'
}

export function createLanguageHandler(run: Generate = generate) {
  return async (context: AssistantContext, actor: Actor | undefined, body: Record<string, unknown>,
    ts: string, signal: AbortSignal): Promise<WireReply[]> => {
    const text = commandText(body.text)
    const timeZone = typeof body.time_zone === 'string' && /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(body.time_zone) ?
      body.time_zone : text.match(/[A-Za-z]+\/[A-Za-z0-9_+/-]+/)?.[0] ?? text.match(/\bUTC\b/i)?.[0] ?? null
    const candidates = selectCandidates(text)
    if (!candidates.length) return [context.message(clarification)]
    const exact = candidates.length === 1 && candidates[0]!.aliases.some(alias => literal(alias) === literal(text)) ?
      candidates[0]!.tool : undefined
    let entry = exact
    let supplied: Record<string, unknown> = {}
    if (!entry) {
      let output: string
      try {
        output = await run(promptFor(text, candidates, ts, timeZone), signal)
      } catch (error) {
        if (signal.aborted) return []
        return [context.message(error instanceof InferenceError ? error.message : 'Модель сейчас недоступна.')]
      }
      if (signal.aborted) return []
      const choice = parseChoice(output)
      if (!choice || Object.keys(choice).some(key => key !== 'name' && key !== 'arguments') ||
          !isObject(choice.arguments)) return [context.message(clarification)]
      entry = candidates.find(item => item.tool.name === choice.name)?.tool
      if (!entry) return [context.message(clarification)]
      supplied = choice.arguments
    }
    const grounded = exact ? exactArguments(entry.name, text, ts) : {}
    const args: Record<string, unknown> = {}
    for (const [name, schema] of Object.entries(entry.parameters.properties)) {
      if (Object.hasOwn(grounded, name)) {
        args[name] = grounded[name]
        continue
      }
      if (!Object.hasOwn(supplied, name)) continue
      const raw = supplied[name]
      const value = schema.type === 'integer' && typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : raw
      if (/(?:^|_)(?:zone|zone_a|zone_b|order)_id$/.test(name) && !presentNumber(text, value)) continue
      args[name] = value
    }
    if (Object.hasOwn(entry.parameters.properties, 'time_zone')) {
      if (timeZone) args.time_zone = timeZone
      else delete args.time_zone
    }
    const missing = entry.parameters.required.filter(name => args[name] == null)
    if (missing.length) return [context.message('Укажите ' + missing.map(name => fieldNames[name] ?? name).join(', ') + '.')]
    if (isControlMutation(entry.name) && !canWrite(entry.name, text, args)) {
      return [context.message('Сформулируйте одну команду с явным действием и нужными параметрами.')]
    }
    if (signal.aborted) return []
    const replies = await callLlmTool(context, actor, { name: entry.name, arguments: args }, ts)
    return [...replies, { type: 'llm_selected_tool', payload: { name: entry.name, arguments: args } },
      context.message(answerFromResult(replies[0]))]
  }
}
export const handleLanguage = createLanguageHandler()
