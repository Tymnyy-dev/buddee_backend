import {normalize} from './parameters.js';

/**
 * Rules for commands that change state: what a phrase must say to count as an
 * explicit command, and how a question about such a command is answered.
 */

export const WRITE_INTENT: Record<string, RegExp> = {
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
export function canWrite(name: string, phrase: string, args: Record<string, unknown>) {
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

export const FILTER_TOOLS = new Set([
  'set_minimum_order_price',
  'set_max_pickup_distance',
  'set_target_hourly_income',
  'exclude_area',
  'include_area',
  'reset_filters',
]);
export const QUESTION_REPLY =
  'Это вопрос, поэтому я ничего не меняю. Чтобы выполнить действие, скажите команду, например «начни смену».';

/** Распознаёт вопрос по знаку или по вопросительному слову: голосовой ввод приходит без пунктуации. */
export function isQuestion(phrase: string) {
  const text = normalize(phrase).trim();
  return (
    text.includes('?') ||
    /^(?:а\s+)?(?:какой|какая|какое|какие|каков[а-я]*|сколько|почему|зачем|когда|что|как|где|куда|есть ли)(?:\s|$)|(?:^|\s)ли(?:\s|$)/.test(
      text,
    )
  );
}
