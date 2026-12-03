/**
 * Грамматика быстрых голосовых команд для Vosk. Список фраз совпадает с
 * `buddee_web/src/features/voice/commands.ts`, чтобы веб и сервер понимали одно
 * и то же. Vosk выбирает фразу только из этого списка, поэтому всё остальное
 * должно уйти в `[unk]` и дальше в Whisper.
 */

const phrases = [
  'начать смену', 'начни смену', 'открой смену',
  'закрыть смену', 'закрой смену', 'заверши смену',
  'статус смены', 'смена активна', 'проверь статус смены',
  'обновить заказы', 'обнови заказы', 'обнови список заказов',
  'прочитай первый заказ', 'озвучь первый заказ',
  'расскажи про первый заказ', 'покажи первый заказ',
  'выбери первый заказ', 'выбрать первый заказ',
  'взять заказ', 'возьми заказ', 'прими заказ', 'прими выбранный заказ',
  'взять первый заказ', 'возьми первый заказ', 'прими первый заказ',
  'скрыть выбранный заказ', 'скрой выбранный заказ', 'скрой заказ',
  'не бери заказ', 'не бери первый заказ',
  'да', 'нет', 'подтверждаю', 'подтверди', 'отмена', 'отмени',
  'не подтверждаю', 'не отправляй',
];

const units = [
  '', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь',
  'восемь', 'девять', 'десять', 'одиннадцать', 'двенадцать',
  'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать',
  'семнадцать', 'восемнадцать', 'девятнадцать',
];
const tens = [
  '', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят',
  'семьдесят', 'восемьдесят', 'девяносто',
];
const hundreds = [
  '', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот',
  'семьсот', 'восемьсот', 'девятьсот',
];
const numberWords = new Map<string, number>([
  ...units.map((word, index) => [word, index] as const),
  ...tens.slice(2).map((word, index) => [word, (index + 2) * 10] as const),
  ...hundreds.slice(1).map((word, index) => [word, (index + 1) * 100] as const),
  ['одна', 1],
  ['две', 2],
]);
const spokenNumbers = [...numberWords.keys()].filter(Boolean);

const selectionPrefixes = [
  'выбери заказ номер', 'выбрать заказ номер', 'выбери заказ',
];
const takePrefixes = [
  'прими заказ номер', 'возьми заказ номер', 'взять заказ номер',
  'прими заказ', 'возьми заказ', 'взять заказ',
];
const bidPrefixes = ['предложить', 'предложи', 'ставь', 'поставь'];
const ordinals = ['второй', 'третий', 'четвёртый', 'четвертый', 'пятый'];
const ordinalPhrases = [
  ...['прими', 'возьми'].flatMap((verb) =>
    ordinals.map((word) => `${verb} ${word} заказ`),
  ),
  ...ordinals.map((word) => `выбери ${word} заказ`),
];
const smallAmounts = ['один рубль', 'два рубля', 'три рубля', 'четыре рубля'];
const thousands = ['тысяча', 'одна тысяча', 'две тысячи', 'пять тысяч'];

/** Фразы, которые Vosk может вернуть как результат. */
export const grammarPhrases: readonly string[] = [
  ...phrases,
  ...ordinalPhrases,
  ...[...takePrefixes, ...selectionPrefixes].flatMap((prefix) =>
    spokenNumbers.map((word) => `${prefix} ${word}`),
  ),
  ...bidPrefixes.flatMap((prefix) => [
    ...spokenNumbers.map((word) => `${prefix} ${word}`),
    ...spokenNumbers.map((word) => `${prefix} ${word} рублей`),
    ...smallAmounts.map((amount) => `${prefix} ${amount}`),
  ]),
  ...thousands,
];

const known = new Set(grammarPhrases);

/** Список для `KaldiRecognizer`: фразы и `[unk]` для всего остального. */
export function commandGrammar(): string[] {
  return [...grammarPhrases, '[unk]'];
}

function readGroup(words: string[]) {
  let result = 0;
  let previous = 1000;
  for (const word of words) {
    const value = numberWords.get(word);
    if (
      !value ||
      previous < 20 ||
      (previous < 100 && value >= 10) ||
      (previous < 1000 && value >= 100)
    ) {
      return undefined;
    }
    result += value;
    previous = value;
  }
  return result;
}

function readNumber(text: string) {
  const parts = text.split(/(?:^| )тысяч(?:а|и)?(?: |$)/);
  if (parts.length === 1) {
    return readGroup(parts[0]!.split(' '));
  }
  if (parts.length !== 2) {
    return undefined;
  }
  const high = parts[0] ? readGroup(parts[0].split(' ')) : 1;
  const low = parts[1] ? readGroup(parts[1].split(' ')) : 0;
  return high !== undefined && low !== undefined ? high * 1000 + low : undefined;
}

/**
 * Возвращает фразу для обработчика команд или `undefined`, если Vosk вернул
 * не команду целиком (пусто, `[unk]`, часть фразы). Суммы ставок переводятся в
 * цифры («ставь триста» → «ставь 300»), как их понимает разбор `ставь N`.
 */
export function commandFromSpeech(text: string): string | undefined {
  const phrase = text.toLowerCase().trim().replace(/\s+/g, ' ');
  if (!known.has(phrase)) {
    return undefined;
  }
  const bid = bidPrefixes.find((prefix) => phrase.startsWith(`${prefix} `));
  if (!bid) {
    return phrase;
  }
  const amount = /^(.+?)(?: (?:рубль|рубля|рублей))?$/.exec(
    phrase.slice(bid.length + 1),
  );
  const value = amount ? readNumber(amount[1]!) : undefined;
  return value ? `ставь ${value}` : undefined;
}
