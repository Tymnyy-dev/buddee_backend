import {OFF_TOPIC} from './examples.js';

/** Reciprocal-rank-fusion constant: larger values flatten rank differences. */
const RANK_OFFSET = 2;

/** How much the leader must outscore the runner-up to run without asking. */
const LEAD_RATIO = 1.35;

/** Minimum semantic score to run a function both rankings agree on. */
export const AGREE_MIN_SCORE = 0.2;

/** Minimum semantic score to run a function the rankings disagree on. */
export const DISAGREE_MIN_SCORE = 0.35;

/** Minimum semantic score of a leader that clearly outranks the runner-up. */
const DOMINANT_MIN_SCORE = 0.3;

/** How many times the semantic leader must outscore the semantic runner-up. */
const DOMINANT_RATIO = 1.5;

/**
 * Word stems of the assistant's domain: orders, zones, shifts, money, demand.
 * A phrase with none of them never runs a function by itself, so a request
 * such as «прогноз погоды» or «найди шиномонтаж» is not mistaken for a command.
 * Time words («час», «вечер») are left out on purpose: they occur everywhere.
 */
const DOMAIN_STEMS = [
  'заказ', 'вызов', 'заявк', 'зон', 'район', 'смен', 'спрос', 'цен', 'ставк',
  'стоимост', 'руб', '₽', 'км', 'километр', 'метр', 'доход', 'выруч', 'заработ',
  'накап', 'накоп', 'получ', 'прибыл', 'выгод', 'пассажир', 'подач', 'поезд',
  'рейс', 'фильтр', 'карт', 'пик', 'перерыв', 'пауз', 'отдох', 'обед', 'график',
  'расписан', 'статистик', 'цел', 'расход', 'чист', 'средн', 'горяч', 'такси',
  'клиент', 'работ', 'день', 'дня', 'дней', 'недел', 'итог', 'результат',
  'направлен', 'ожидан', 'ехат', 'поехат', 'переех', 'перемест', 'остат',
  'домой', 'заканчив', 'выход', 'выйт', 'ограничен', 'точк', 'пообед',
  'ажиотаж', 'отвез', 'отвоз',
];
// «район» ищется и внутри слова: распознавание иногда склеивает «верни район».
const DOMAIN_WORDS = new RegExp(
  `(?<![а-я])(?:${DOMAIN_STEMS.join('|')})|район`,
  'u',
);

/** Whether the phrase mentions anything the assistant can act on. */
export function hasDomainWords(text: string) {
  return DOMAIN_WORDS.test(text.toLowerCase().replaceAll('ё', 'е'));
}

/** A function name with its semantic score. */
export interface Scored {
  name: string;
  score: number;
}

/** Result of combining the lexical and semantic rankings. */
export interface Fused {
  /** The function to run now, or null when the driver should be asked. */
  auto: string | null;
  /** Up to two likeliest functions, best first. */
  options: string[];
  /** True when the request is outside the assistant's scope. */
  offTopic?: boolean;
}

/**
 * Merges the lexical and semantic rankings by reciprocal rank. The leader
 * runs only when it clearly beats the runner-up and the semantic score is
 * high enough: a lower bar when both rankings put it first, a higher one
 * otherwise. This keeps phrases that match nothing from running a function.
 * A confident lone lexical candidate must also be in the semantic top three.
 * Without a semantic ranking nothing runs automatically.
 */
export function fuse(
  lexical: string[],
  semantic: Scored[] | null,
  lexicalConfident = false,
  domain = true,
): Fused {
  if (semantic === null) {
    return {auto: null, options: lexical.slice(0, 2)};
  }
  if (semantic[0]?.name === OFF_TOPIC) {
    return {auto: null, options: [], offTopic: true};
  }
  if (!domain) {
    // Ни одного слова предметной области: автозапуска нет. Если MiniLM хоть
    // как-то видит «вне темы», это отказ, иначе вопрос по лучшим кандидатам.
    if (semantic.some((item) => item.name === OFF_TOPIC)) {
      return {auto: null, options: [], offTopic: true};
    }
  }
  semantic = semantic.filter((item) => item.name !== OFF_TOPIC);
  const scores = new Map<string, number>();
  for (const ranking of [lexical, semantic.map((item) => item.name)]) {
    ranking.forEach((name, index) => {
      scores.set(name, (scores.get(name) ?? 0) + 1 / (RANK_OFFSET + index + 1));
    });
  }
  const ranked = [...scores].sort((a, b) => b[1] - a[1]);
  const [first, second] = ranked;
  const options = ranked.slice(0, 2).map(([name]) => name);
  if (!first) {
    return {auto: null, options};
  }
  const name = first[0];
  let clear = !second || first[1] / second[1] >= LEAD_RATIO;
  // Оба ранжировщика ставят функцию первой, а MiniLM заметно уверенней в ней,
  // чем в следующей: общий лексический хвост («куда сейчас лучше…») не повод
  // переспрашивать.
  const top = semantic[0];
  const next = semantic[1];
  if (
    !clear &&
    top?.name === name &&
    lexical[0] === name &&
    top.score >= DOMINANT_MIN_SCORE &&
    (!next || top.score >= next.score * DOMINANT_RATIO)
  ) {
    clear = true;
  }
  if (
    lexicalConfident &&
    !semantic.slice(0, 3).some((item) => item.name === lexical[0])
  ) {
    clear = false;
  }
  const agree = lexical[0] === name && semantic[0]?.name === name;
  const score = semantic.find((item) => item.name === name)?.score ?? -1;
  const enough = score >= (agree ? AGREE_MIN_SCORE : DISAGREE_MIN_SCORE);
  return {auto: clear && enough && domain ? name : null, options};
}
