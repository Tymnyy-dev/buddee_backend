import {grammarPhrases} from '../speech/vosk-grammar.js';
import {normalize, WORDS} from './parameters.js';

const MIN_LENGTH = 5;

/** Фразы управления, которых нет в грамматике Vosk. */
const COMMAND_PHRASES = [
  'начинаю смену', 'заканчиваю работу', 'закончи смену', 'останови смену',
  'установи минимальную цену', 'не показывай заказы дешевле',
  'исключи зону', 'верни зону', 'сбрось фильтры',
];

const lexicon = (() => {
  const words = new Set<string>(Object.keys(WORDS));
  for (const phrase of [...grammarPhrases, ...COMMAND_PHRASES]) {
    for (const word of normalize(phrase).match(/[а-я]+/g) ?? []) {
      words.add(word);
    }
  }
  return [...words];
})();
const known = new Set(lexicon);

/** Edit distance between two words, or `limit + 1` when it exceeds `limit`. */
function distance(a: string, b: string, limit: number) {
  if (Math.abs(a.length - b.length) > limit) {
    return limit + 1;
  }
  let previous = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        previous[j]! + 1,
        row[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = row;
  }
  return previous[b.length]!;
}

/** The single lexicon word one edit away from `word`, if there is exactly one. */
function nearest(word: string) {
  const found = lexicon.filter((item) => distance(word, item, 1) <= 1);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * Исправляет слова, которые распознаватель исказил на одну букву («ночни
 * смену» → «начни смену»). Меняет только неизвестные слова из пяти и более
 * букв и только при единственном близком слове лексикона команд.
 */
export function correctSpelling(text: string) {
  return text.replace(/[а-яё]+/gi, (word) => {
    const lower = normalize(word);
    if (lower.length < MIN_LENGTH || known.has(lower)) {
      return word;
    }
    const fixed = nearest(lower);
    return fixed === undefined
      ? word
      : word[0] === word[0]!.toUpperCase()
        ? fixed[0]!.toUpperCase() + fixed.slice(1)
        : fixed;
  });
}
