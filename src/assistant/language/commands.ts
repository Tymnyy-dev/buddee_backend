import type {Actor} from '../../domain/request.js';
import type {AssistantContext, WireReply} from '../context.js';
import {commandText} from '../commands/driver-utterance.js';
import {isControlMutation} from '../control.js';
import {callLlmTool, llmToolCatalog} from '../llm-tools.js';
import {generate, InferenceError} from './inference.js';
import type {Generate} from './inference.js';
import {russianExamples} from './examples.js';
import {extractParameters, normalize} from './parameters.js';
import {
  CONFIRM_REQUIRED,
  requestConfirmation,
  takeConfirmation,
} from './confirmation.js';
import {planCompound} from './compound.js';
import {recordUtterance} from './metrics.js';
import {fuse} from './fusion.js';
import {languageEngine} from './inference.js';
import {rankSemantic} from './semantic-client.js';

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
  start_shift: [
    'Начинаю смену',
    'Начни смену',
    'Начать смену',
    'Открой смену',
  ],
  end_shift: [
    'Заканчиваю работу',
    'Заверши смену',
    'Закрой смену',
    'Закрыть смену',
  ],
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
    /(?:начни|начать|начинаю|начинай|открой|открыть|открываю|запусти|запустить|стартую|стартуй)[^.?!]*(?:смену|работу)/,
  end_shift:
    /(?:заверши|завершить|завершаю|закрой|закрыть|закрываю|заканчиваю|закончи|закончить|останови|остановить)[^.?!]*(?:смену|работу)/,
  set_minimum_order_price:
    /(?:не показывай|не предлагай|установи|установить|поставь|поставить|зад[а-я]*|фильтруй|фильтровать)[^.?!]*(?:цен[ауые]|дешевле|заказ[а-я]*)/,
  set_max_pickup_distance:
    /(?:показывай|установи|ограничь|поставь|не предлагай)[^.?!]*(?:подач[а-я]*|км|километр)/,
  set_target_hourly_income:
    /(?:хочу зарабатывать|установи|установить|поставь|поставить|зад[а-я]*)[^.?!]*(?:в час|цел[а-я]* доход)/,
  exclude_area:
    /(?:исключи|убери|не предлагай)[^.?!]*(?:зон[а-я]*|район[а-я]*)/,
  include_area:
    /(?:верни|включи|разреши|снова показывай)[^.?!]*(?:зон[а-я]*|район[а-я]*)/,
  reset_filters:
    /(?:сбрось|сбросить|очисти|сними|убери)[^.?!]*(?:фильтр[а-я]*|ограничени[а-я]*)|покажи заказы без ограничени[а-я]*/,
};
function canWrite(name: string, phrase: string, args: Record<string, unknown>) {
  const text = normalize(phrase);
  if (
    !WRITE_INTENT[name]?.test(text) ||
    /(?:,|[.!]|\sи\s)\s*(?:начни|начать|начинаю|заверши|завершить|закрыть|закончить|законч[иа]|закрой|установи|выстави|исключи|показывай|не предлагай)|\?|\bif\b|(?:^|\s)(?:если|или|можно ли|надо ли|не (?:нач|закр|заверш|устанав|исключ))[а-я\s]/.test(
      text,
    )
  ) {
    return false;
  }
  if (
    name === 'start_shift' ||
    name === 'end_shift' ||
    name === 'reset_filters'
  ) {
    return true;
  }
  return typeof Object.values(args)[0] === 'number';
}

const FILTER_TOOLS = new Set([
  'set_minimum_order_price',
  'set_max_pickup_distance',
  'set_target_hourly_income',
  'exclude_area',
  'include_area',
  'reset_filters',
]);
const QUESTION_REPLY =
  'Это вопрос, поэтому я ничего не меняю. Чтобы выполнить действие, скажите команду, например «начни смену».';

/** Распознаёт вопрос по знаку или по вопросительному слову: голосовой ввод приходит без пунктуации. */
function isQuestion(phrase: string) {
  const text = normalize(phrase).trim();
  return (
    text.includes('?') ||
    /^(?:а\s+)?(?:какой|какая|какое|какие|каков[а-я]*|сколько|почему|зачем|когда|что|как|где|куда|есть ли)(?:\s|$)|(?:^|\s)ли(?:\s|$)/.test(
      text,
    )
  );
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

const OFF_TOPIC_REPLY =
  'Я помогаю с заказами, спросом и настройками смены. Переформулируйте запрос.';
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

/** Reads the text shared by the tool result and the driver reply. */
export function answerFromResult(frame: WireReply | undefined): string {
  const payload = frame?.payload;
  return isObject(payload) && typeof payload.message === 'string'
    ? payload.message
    : CLARIFICATION;
}

/** Runs several filter commands from one phrase, stopping at the first failure. */
async function executeCompound(
  context: AssistantContext,
  actor: Actor | undefined,
  steps: {name: string; args: Record<string, unknown>}[],
  ts: string,
): Promise<WireReply[]> {
  const frames: WireReply[] = [];
  const done: string[] = [];
  for (const step of steps) {
    const replies = await callLlmTool(
      context,
      actor,
      {name: step.name, arguments: step.args},
      ts,
    );
    frames.push(...replies, {
      type: 'llm_selected_tool',
      payload: {name: step.name, arguments: step.args},
    });
    const text = answerFromResult(replies[0]);
    const status = (replies[0]?.payload as {status?: unknown}).status;
    if (status !== 'ok') {
      done.push(`Не выполнено: ${text}`);
      break;
    }
    done.push(text);
  }
  return [...frames, context.message(done.join(' '))];
}

/** Finds a catalog entry by function name. */
function toolByName(name: string) {
  return index.find((item) => item.tool.name === name)?.tool;
}

/** Short driver-facing label of a function: its first sentence. */
function label(name: string) {
  const description = toolByName(name)?.description ?? name;
  return description.split(/(?<=[?.])\s/)[0]!.replace(/\.$/, '');
}

/** Asks the driver which of the likeliest functions was meant. */
function optionsQuestion(options: string[]) {
  const [first, second] = options;
  return first && second
    ? `Уточните: «${label(first)}» или «${label(second)}»? Повторите запрос подробнее.`
    : CLARIFICATION;
}

const CONFIRMATION_PROMPTS: Record<string, string> = {
  end_shift: 'Завершить смену? Скажите «да» или «нет».',
};

/** Calls a tool and builds the frames shared by every utterance path. */
async function executeTool(
  context: AssistantContext,
  actor: Actor | undefined,
  name: string,
  args: Record<string, unknown>,
  ts: string,
): Promise<WireReply[]> {
  const replies = await callLlmTool(
    context,
    actor,
    {name, arguments: args},
    ts,
  );
  return [
    ...replies,
    {type: 'llm_selected_tool', payload: {name, arguments: args}},
    context.message(answerFromResult(replies[0])),
  ];
}

/**
 * Reads the text as an answer to a pending confirmation. Returns replies when
 * the answer was handled, or null so the text is processed as a new phrase.
 */
export async function answerConfirmation(
  context: AssistantContext,
  actor: Actor | undefined,
  text: string,
  ts: string,
): Promise<WireReply[] | null> {
  const confirmation = takeConfirmation(context, text, ts);
  if (confirmation.kind === 'expired') {
    recordUtterance('expired');
  } else if (confirmation.kind === 'declined') {
    recordUtterance('declined');
    return [context.message('Хорошо, смена продолжается.')];
  } else if (confirmation.kind === 'confirmed') {
    return runConfirmed(context, actor, confirmation.call, ts);
  }
  return null;
}

/** Runs a call the driver has just confirmed. */
export async function runConfirmed(
  context: AssistantContext,
  actor: Actor | undefined,
  call: {name: string; args: Record<string, unknown>},
  ts: string,
): Promise<WireReply[]> {
  recordUtterance('confirmed', {tool: call.name});
  return executeTool(context, actor, call.name, call.args, ts);
}

/** Drivers with a model request in progress, across all connections. */
const inFlight = new Set<string>();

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
    const compound = planCompound(text, ts, body.time_zone);
    if (compound) {
      recordUtterance('compound', {candidates: compound.length});
      return executeCompound(context, actor, compound, ts);
    }
    const candidates = selectCandidates(text);
    const count = candidates.length;
    const exact =
      candidates.length === 1 &&
      candidates[0]!.aliases.some((alias) => literal(alias) === literal(text))
        ? candidates[0]!.tool
        : undefined;
    // Один уверенный кандидат (не меньше двух совпавших слов) выполняется без
    // модели: записывающие команды всё равно проходят `canWrite` ниже.
    const single = candidates.length === 1 ? candidates[0]! : undefined;
    const matches = single && 'matches' in single ? Number(single.matches) : 0;
    const confident = single && matches >= 2 ? single.tool : undefined;
    // Однозначную лексику без сверки с MiniLM выполняет только режим с моделью.
    let entry = exact ?? (languageEngine() === 'model' ? confident : undefined);
    let source: 'exact' | 'lexical' | 'fused' | 'llm' | 'fallback' = exact
      ? 'exact'
      : 'lexical';
    let inferenceMs: number | undefined;
    if (!entry && languageEngine() === 'fusion') {
      const semantic = await rankSemantic(text, signal);
      if (signal.aborted) {
        recordUtterance('cancelled');
        return [];
      }
      // Без MiniLM остаётся прежняя лексика: уверенный единственный кандидат.
      const fused =
        semantic === null && confident
          ? {auto: confident.name, options: [confident.name]}
          : fuse(
              candidates.map((item) => item.tool.name),
              semantic,
              confident !== undefined,
            );
      const chosen = fused.auto ? toolByName(fused.auto) : undefined;
      if (fused.offTopic) {
        recordUtterance('off_topic', {candidates: count});
        return [context.message(OFF_TOPIC_REPLY)];
      }
      if (!chosen) {
        recordUtterance(count ? 'clarify' : 'no_candidates', {
          candidates: count,
        });
        return [context.message(optionsQuestion(fused.options))];
      }
      entry = chosen;
      source = semantic === null ? 'lexical' : 'fused';
    }
    if (!entry) {
      if (!count) {
        recordUtterance('no_candidates');
        return [context.message(CLARIFICATION)];
      }
      source = 'llm';
      const key = actor?.id;
      if (key !== undefined && inFlight.has(key)) {
        recordUtterance('busy', {candidates: count});
        return [context.message('Предыдущий запрос ещё обрабатывается.')];
      }
      if (key !== undefined) {
        inFlight.add(key);
      }
      let output: string;
      const started = performance.now();
      try {
        output = await run(
          promptFor(text, candidates),
          signal,
          candidates.map((item) => item.tool.name),
        );
      } catch (error) {
        if (signal.aborted) {
          recordUtterance('cancelled');
          return [];
        }
        // Без модели безопасно выполнить только единственного кандидата,
        // который не меняет состояние смены или фильтров.
        const only = candidates.length === 1 ? candidates[0]!.tool : undefined;
        if (
          error instanceof InferenceError &&
          only &&
          !isControlMutation(only.name)
        ) {
          entry = only;
          source = 'fallback';
        } else {
          recordUtterance('model_error', {candidates: count});
          return [
            context.message(
              error instanceof InferenceError
                ? error.message
                : 'Модель сейчас недоступна.',
            ),
          ];
        }
      } finally {
        inferenceMs = performance.now() - started;
        if (key !== undefined) {
          inFlight.delete(key);
        }
      }
      if (!entry) {
        if (signal.aborted) {
          return [];
        }
        const choice = parseChoice(output!);
        entry = candidates.find((item) => item.tool.name === choice)?.tool;
        if (!entry) {
          recordUtterance('clarify', {candidates: count, inferenceMs});
          return [context.message(CLARIFICATION)];
        }
      }
    }
    const fields = Object.keys(entry.parameters.properties);
    const ambiguous = fields.filter((name) => extracted.ambiguous.has(name));
    const tool = entry.name;
    if (ambiguous.length) {
      recordUtterance('missing_parameters', {tool, candidates: count, inferenceMs});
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
      recordUtterance('missing_parameters', {tool, candidates: count, inferenceMs});
      return [
        context.message(
          'Укажите ' +
            missing.map((name) => FIELD_NAMES[name] ?? name).join(', ') +
            '.',
        ),
      ];
    }
    if (isControlMutation(entry.name) && !canWrite(entry.name, text, args)) {
      if (isQuestion(text)) {
        // Вопрос ничего не меняет: о фильтрах отвечаем их текущими значениями,
        // об остальном объясняем, как отдать команду.
        recordUtterance('question', {tool, candidates: count, inferenceMs});
        if (FILTER_TOOLS.has(entry.name)) {
          return executeTool(context, actor, 'get_filters', {}, ts);
        }
        return [context.message(QUESTION_REPLY)];
      }
      recordUtterance('write_rejected', {tool, candidates: count, inferenceMs});
      return [
        context.message(
          'Сформулируйте одну команду с явным действием и нужными параметрами.',
        ),
      ];
    }
    if (signal.aborted) {
      recordUtterance('cancelled');
      return [];
    }
    if (CONFIRM_REQUIRED.has(entry.name)) {
      requestConfirmation(context, entry.name, args, ts);
      recordUtterance('confirm_requested', {
        tool,
        candidates: count,
        inferenceMs,
      });
      return [
        context.message(
          CONFIRMATION_PROMPTS[entry.name] ??
            'Подтвердить действие? Скажите «да» или «нет».',
          null,
          null,
          'confirm',
        ),
      ];
    }
    const replies = await executeTool(context, actor, entry.name, args, ts);
    recordUtterance(
      source === 'llm' ? 'executed' : source,
      {tool, candidates: count, inferenceMs},
    );
    return replies;
  };
}

/** Handles driver utterances using the configured inference worker. */
export const handleLanguage = createLanguageHandler();
