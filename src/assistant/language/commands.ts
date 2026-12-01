import type {Actor} from '../../domain/request.js';
import type {AssistantContext, WireReply} from '../context.js';
import {commandText} from '../commands/driver-utterance.js';
import {isControlMutation} from '../control.js';
import {callLlmTool, llmToolCatalog} from '../llm-tools.js';
import {generate, InferenceError} from './inference.js';
import type {Generate} from './inference.js';
import {russianExamples} from './examples.js';
import {extractParameters, normalize} from './parameters.js';
import {observeSemanticCandidates} from './semantic-shadow.js';

const EXACT_PHRASES: Record<string, string[]> = {
  get_best_demand_zones: [
    'Где сейчас больше всего заказов?',
    'Куда сейчас лучше поехать?',
  ],
  get_demand_forecast: [
    'Где будет спрос через час?',
    'Где через 30 минут будет больше заказов?',
  ],
  get_area_demand: ['Много ли заказов в зоне 5?', 'Какой спрос в зоне 12?'],
  compare_areas: [
    'Где лучше работать в зоне 3 или 5?',
    'Сравни спрос двух зон',
  ],
  get_best_shift_time: ['Во сколько завтра лучше выйти на смену?'],
  get_destination_score: ['Стоит ли ехать в этот район?'],
  get_recommended_price: [
    'Какую цену поставить?',
    'Какую цену предложить за заказ 123?',
    'Какую ставку поставить?',
  ],
  get_minimum_price: ['Меньше какой цены не стоит ехать?'],
  get_today_income: [
    'Сколько я сегодня заработал?',
    'Какая у меня сегодня выручка?',
    'Мой заработок за сегодня',
  ],
  evaluate_order: ['Выгоден ли этот заказ?', 'Стоит ли брать этот заказ?'],
  get_shift_end_recommendation: [
    'Заканчивать смену или ещё поработать?',
    'Пора домой?',
  ],
  set_minimum_order_price: [
    'Не показывай заказы дешевле 300 рублей',
    'Установи минимальную цену 400 рублей',
  ],
  set_max_pickup_distance: [
    'Показывай подачу не дальше двух километров',
    'Установи максимальную подачу 2 км',
  ],
  set_target_hourly_income: [
    'Хочу зарабатывать 800 рублей в час',
    'Установи целевой доход 500 рублей в час',
  ],
  exclude_area: ['Исключи зону 5', 'Не предлагай заказы в зону 5'],
  start_shift: ['Начинаю смену', 'Начни смену', 'Открой смену'],
  end_shift: ['Заканчиваю работу', 'Заверши смену', 'Закрой смену'],
  show_demand_heatmap: ['Покажи карту спроса', 'Открой тепловую карту'],
  show_profitable_zones: [
    'Покажи выгодные районы',
    'Покажи перспективные зоны',
  ],
};

const stopWords = new Set(
  'а в во для до за и из или к как ли на о от по про с у я мне мой моя мою это этот пожалуйста'.split(
    ' ',
  ),
);
function tokens(text: string) {
  return (
    normalize(text)
      .match(/[а-яa-z]+/g)
      ?.filter((word) => !stopWords.has(word))
      .map((word) => (word.length >= 5 ? word.slice(0, 4) : word)) ?? []
  );
}

type Entry = (typeof llmToolCatalog)[number];
const index = llmToolCatalog.map((tool) => {
  const examples = russianExamples[tool.name] ?? [];
  const samples = [tool.description, ...examples].map((text) => ({
    text,
    words: new Set(tokens(text)),
  }));
  return {tool, aliases: EXACT_PHRASES[tool.name] ?? [], samples};
});
const occurrences = new Map<string, number>();
for (const {samples} of index) {
  for (const word of new Set(samples.flatMap((sample) => [...sample.words]))) {
    occurrences.set(word, (occurrences.get(word) ?? 0) + 1);
  }
}
function weight(word: string) {
  return 1 + Math.log((index.length + 1) / ((occurrences.get(word) ?? 0) + 1));
}

function literal(text: string) {
  return normalize(text)
    .replace(/[^а-яa-z0-9/]+/g, ' ')
    .trim();
}

/** Ranks tool candidates using the driver's Russian utterance. */
export function selectCandidates(text: string) {
  const exact = index.filter((item) =>
    item.aliases.some((alias) => literal(alias) === literal(text)),
  );
  if (exact.length === 1) {
    return exact;
  }
  const query = new Set(tokens(text));
  const candidates = index
    .map((item) => {
      const ranked = item.samples
        .map(({text: sample, words}, sampleIndex) => {
          const matched = [...query].filter((word) => words.has(word));
          const score =
            matched.reduce((sum, word) => sum + weight(word), 0) /
            Math.sqrt(words.size || 1);
          return {
            example: sampleIndex === 0 ? null : sample,
            score,
            matches: matched.length,
          };
        })
        .sort((a, b) => b.score - a.score);
      return {
        ...item,
        score: ranked[0]?.score ?? 0,
        matches: ranked[0]?.matches ?? 0,
        example: ranked.find((sample) => sample.example && sample.score > 0)
          ?.example,
      };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  const [first, second, third] = candidates;
  const alternatives = /(?:^|\s)(?:или|либо|если)(?=$|[^а-я])/u.test(
    normalize(text),
  );
  if (
    alternatives ||
    !first ||
    first.matches < 2 ||
    first.matches * 2 < query.size
  ) {
    return candidates;
  }
  if (second && first.score >= second.score * 1.65) {
    return candidates.slice(0, 1);
  }
  if (
    second &&
    third &&
    second.matches >= 2 &&
    second.score >= third.score * 1.4
  ) {
    return candidates.slice(0, 2);
  }
  return candidates;
}

const WRITE_INTENT: Record<string, RegExp> = {
  start_shift:
    /(?:начни|начинаю|открой|открываю|запусти|стартую)[^.?!]*(?:смену|работу)/,
  end_shift:
    /(?:заверши|завершаю|закрой|закрываю|заканчиваю|закончи|останови)[^.?!]*(?:смену|работу)/,
  set_minimum_order_price:
    /(?:не показывай|не предлагай|установи|поставь|зад[а-я]*|фильтруй)[^.?!]*(?:цен[ауые]|дешевле|заказ[а-я]*)/,
  set_max_pickup_distance:
    /(?:показывай|установи|ограничь|поставь|не предлагай)[^.?!]*(?:подач[а-я]*|км|километр)/,
  set_target_hourly_income:
    /(?:хочу зарабатывать|установи|поставь|зад[а-я]*)[^.?!]*(?:в час|цел[а-я]* доход)/,
  exclude_area:
    /(?:исключи|убери|не предлагай)[^.?!]*(?:зон[а-я]*|район[а-я]*)/,
};
function canWrite(name: string, phrase: string, args: Record<string, unknown>) {
  const text = normalize(phrase);
  if (
    !WRITE_INTENT[name]?.test(text) ||
    /(?:,|[.!]|\sи\s)\s*(?:начни|начинаю|заверши|законч[иа]|закрой|установи|выстави|исключи|показывай|не предлагай)|\?|\bif\b|(?:^|\s)(?:если|или|можно ли|надо ли|не (?:нач|закр|заверш|устанав|исключ))[а-я\s]/.test(
      text,
    )
  ) {
    return false;
  }
  if (name === 'start_shift' || name === 'end_shift') {
    return true;
  }
  return typeof Object.values(args)[0] === 'number';
}

function parseChoice(text: string) {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) &&
      Object.keys(parsed).length === 1 &&
      typeof parsed.name === 'string'
      ? parsed.name
      : null;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CLARIFICATION =
  'Уточните запрос. Укажите номер зоны или заказа, если он нужен для ответа.';
const FIELD_NAMES: Record<string, string> = {
  zone_id: 'номер зоны',
  from_zone_id: 'номер текущей зоны',
  to_zone_id: 'номер зоны назначения',
  zone_a_id: 'номер первой зоны',
  zone_b_id: 'номер второй зоны',
  time_zone: 'часовой пояс, например Europe/Moscow',
  goal_rub: 'дневную цель в рублях',
  arrival_in_minutes: 'время до прибытия в минутах',
  price_rub: 'цену в рублях',
  distance_m: 'дистанцию',
  income_rub: 'целевой доход в час',
};

function promptFor(
  text: string,
  candidates: {tool: Entry; example?: string | null}[],
) {
  const catalog = candidates
    .map(({tool, example}) =>
      [
        tool.name,
        tool.description,
        ...(example ? ['пример: ' + example] : []),
      ].join(' | '),
    )
    .join('\n');
  return [
    'Определи цель фразы водителя. Выбери одну функцию. Ответ только в JSON: {"name":"имя функции"}.',
    candidates.length === 1
      ? 'В списке одна функция. Если вопрос или команда подходит под её описание, выбери её. Отсутствующие параметры проверит сервер. Только если смысл другой, выбери {"name":"clarify"}.'
      : 'Если цели нет в списке или фраза допускает несколько действий, выбери {"name":"clarify"}.',
    'Функции:',
    catalog,
    'Фраза водителя: ' + JSON.stringify(text),
  ].join('\n');
}

const STATUSES: Record<string, string> = {
  insufficient_data: 'Для ответа пока недостаточно данных.',
  invalid_arguments: CLARIFICATION,
  unknown_zone: 'Зона не найдена. Проверьте её номер.',
  order_unavailable: 'Этот заказ недоступен. Укажите номер доступного заказа.',
  order_ambiguous: 'Уточните номер заказа.',
  shift_required: 'Сначала начните смену или задайте контекст заказа.',
  unauthorized: 'Для этого запроса нужен авторизованный водитель.',
  forbidden: 'Для этого водителя действие недоступно.',
  driver_busy: 'Сначала завершите назначенный заказ.',
};
const METRICS: Record<string, string> = {
  gross_earnings_rub: 'Выручка',
  average_order_price_rub: 'Средний чек',
  recommended_price_rub: 'Рекомендуемая цена',
  market_price_rub: 'Рыночная цена',
  minimum_target_price_rub: 'Минимальная целевая цена',
  net_income_rub: 'Чистый доход',
  net_hourly_income_rub: 'Чистый доход в час',
  gross_income_per_hour_rub: 'Выручка в час',
  remaining_rub: 'До цели осталось',
  pickup_cost_rub: 'Стоимость подачи',
  estimated_cost_rub: 'Расходы на переезд',
};
const currency = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'RUB',
});

/** Converts a tool reply into text suitable for the driver. */
export function answerFromResult(frame: WireReply | undefined) {
  const payload = frame?.payload;
  if (!isObject(payload)) {
    return CLARIFICATION;
  }
  if (typeof payload.message === 'string') {
    return payload.message;
  }
  if (payload.status !== 'ok') {
    return STATUSES[String(payload.status)] ?? CLARIFICATION;
  }
  if (!isObject(payload.data)) {
    return 'Функция выполнена.';
  }
  const data = payload.data;
  if (typeof data.active === 'boolean') {
    return data.active ? 'Смена начата.' : 'Смена завершена.';
  }
  const values = Object.entries(METRICS).flatMap(([key, label]) =>
    typeof data[key] === 'number'
      ? [label + ' — ' + currency.format(data[key])]
      : [],
  );
  if (values.length) {
    return values.slice(0, 3).join('. ') + '.';
  }
  if (isObject(data.filters)) {
    return 'Фильтры обновлены.';
  }
  if (typeof data.target_hourly_income_rub === 'number') {
    return (
      'Целевой доход в час — ' +
      currency.format(data.target_hourly_income_rub) +
      '.'
    );
  }
  if (typeof data.estimated_minutes === 'number') {
    return `Примерное время в пути — ${data.estimated_minutes} мин.`;
  }
  if (typeof data.winner_zone_id === 'number') {
    return `Выше спрос в зоне ${data.winner_zone_id}.`;
  }
  if (data.tie === true) {
    return 'Прогноз спроса в зонах одинаковый.';
  }
  const zones = Array.isArray(data.zones)
    ? data.zones.filter(isObject)
    : isObject(data.zone)
      ? [data.zone]
      : Array.isArray(data.destinations)
        ? data.destinations.filter(isObject)
        : [];
  if (zones.length) {
    const names = zones.slice(0, 5).map((zone) => {
      const count = zone.expected_orders ?? zone.expected_dropoffs;
      return typeof count === 'number'
        ? `${zone.zone_id} (≈ ${Math.round(count * 10) / 10})`
        : String(zone.zone_id);
    });
    return 'Зоны по прогнозу: ' + names.join(', ') + '.';
  }
  if (typeof data.starts_at === 'string') {
    return (
      'Начало интервала по часам симулятора — ' +
      data.starts_at.replace('T', ' ').slice(0, 16) +
      '.'
    );
  }
  return 'Функция выполнена. Подробности есть в результате.';
}

/** Creates an assistant command handler with injectable inference. */
export function createLanguageHandler(run: Generate = generate) {
  return async (
    context: AssistantContext,
    actor: Actor | undefined,
    body: Record<string, unknown>,
    ts: string,
    signal: AbortSignal,
  ): Promise<WireReply[]> => {
    const text = commandText(body.text);
    const extracted = extractParameters(text, ts, body.time_zone);
    const candidates = selectCandidates(text);
    observeSemanticCandidates(
      text,
      candidates.map((item) => item.tool.name),
      signal,
    );
    if (!candidates.length) {
      return [context.message(CLARIFICATION)];
    }
    const exact =
      candidates.length === 1 &&
      candidates[0]!.aliases.some((alias) => literal(alias) === literal(text))
        ? candidates[0]!.tool
        : undefined;
    let entry = exact;
    if (!entry) {
      let output: string;
      try {
        output = await run(
          promptFor(text, candidates),
          signal,
          candidates.map((item) => item.tool.name),
        );
      } catch (error) {
        if (signal.aborted) {
          return [];
        }
        return [
          context.message(
            error instanceof InferenceError
              ? error.message
              : 'Модель сейчас недоступна.',
          ),
        ];
      }
      if (signal.aborted) {
        return [];
      }
      const choice = parseChoice(output);
      entry = candidates.find((item) => item.tool.name === choice)?.tool;
      if (!entry) {
        return [context.message(CLARIFICATION)];
      }
    }
    const fields = Object.keys(entry.parameters.properties);
    const ambiguous = fields.filter((name) => extracted.ambiguous.has(name));
    if (ambiguous.length) {
      return [
        context.message(
          'Уточните ' +
            ambiguous.map((name) => FIELD_NAMES[name] ?? name).join(', ') +
            '.',
        ),
      ];
    }
    const args = Object.fromEntries(
      fields
        .filter((name) => Object.hasOwn(extracted.values, name))
        .map((name) => [name, extracted.values[name]]),
    );
    const missing = entry.parameters.required.filter(
      (name) => args[name] == null,
    );
    if (missing.length) {
      return [
        context.message(
          'Укажите ' +
            missing.map((name) => FIELD_NAMES[name] ?? name).join(', ') +
            '.',
        ),
      ];
    }
    if (isControlMutation(entry.name) && !canWrite(entry.name, text, args)) {
      return [
        context.message(
          'Сформулируйте одну команду с явным действием и нужными параметрами.',
        ),
      ];
    }
    if (signal.aborted) {
      return [];
    }
    const replies = await callLlmTool(
      context,
      actor,
      {name: entry.name, arguments: args},
      ts,
    );
    return [
      ...replies,
      {type: 'llm_selected_tool', payload: {name: entry.name, arguments: args}},
      context.message(answerFromResult(replies[0])),
    ];
  };
}

/** Handles driver utterances using the configured inference worker. */
export const handleLanguage = createLanguageHandler();
