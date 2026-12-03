/** Normalizes Russian text for command matching. */
export function normalize(text: string) {
  return text.toLowerCase().replaceAll('ё', 'е');
}

export const WORDS: Record<string, number> = {
  один: 1,
  одного: 1,
  одиннадцать: 11,
  одна: 1,
  одну: 1,
  одной: 1,
  два: 2,
  двух: 2,
  две: 2,
  три: 3,
  трех: 3,
  четыре: 4,
  четырех: 4,
  пять: 5,
  пяти: 5,
  шесть: 6,
  шести: 6,
  семь: 7,
  семи: 7,
  восемь: 8,
  восьми: 8,
  девять: 9,
  десять: 10,
  двенадцать: 12,
  тринадцать: 13,
  четырнадцать: 14,
  пятнадцать: 15,
  шестнадцать: 16,
  семнадцать: 17,
  восемнадцать: 18,
  девятнадцать: 19,
  двадцать: 20,
  тридцать: 30,
  сорок: 40,
  пятьдесят: 50,
  шестьдесят: 60,
  семьдесят: 70,
  восемьдесят: 80,
  девяносто: 90,
  сто: 100,
  двести: 200,
  триста: 300,
  четыреста: 400,
  пятьсот: 500,
  шестьсот: 600,
  семьсот: 700,
  восемьсот: 800,
  девятьсот: 900,
  тысяча: 1000,
  тысячу: 1000,
  тысячи: 1000,
  тысяч: 1000,
  полтора: 1.5,
};
const WORD_PATTERN = Object.keys(WORDS)
  .sort((a, b) => b.length - a.length)
  .join('|');
const QUANTITY = `(?<![а-я0-9.,+−-])(\\d+(?:[.,]\\d+)?|(?:${WORD_PATTERN})(?:\\s+(?:${WORD_PATTERN}))*(?![а-я]))`;
const THOUSANDS = new Set(['тысяча', 'тысячу', 'тысячи', 'тысяч']);

/**
 * Converts digits or Russian number words ("двести пятьдесят", "две тысячи")
 * to a number. Returns NaN for sequences that are not a valid number.
 */
function numberOf(text: string) {
  const words = text.split(/\s+/);
  if (words.length === 1 && Object.hasOwn(WORDS, text)) {
    return WORDS[text]!;
  }
  if (!words.every((word) => Object.hasOwn(WORDS, word))) {
    return Number(text.replace(',', '.'));
  }
  let total = 0;
  let current = 0;
  let last = Infinity;
  for (const word of words) {
    if (THOUSANDS.has(word)) {
      if (current === 0 && total === 0 && words.length > 1) {
        return NaN;
      }
      total += (current || 1) * 1000;
      current = 0;
      last = 1000;
      continue;
    }
    const value = WORDS[word]!;
    // Каждое следующее слово должно быть меньше предыдущего разряда:
    // «двести пятьдесят пять», но не «пять три».
    const magnitude = value >= 100 ? 100 : value >= 20 ? 10 : 1;
    const previous = last >= 1000 ? 1000 : last >= 100 ? 100 : last >= 20 ? 10 : 1;
    if (!Number.isInteger(value) || magnitude >= previous && last !== Infinity) {
      return NaN;
    }
    current += value;
    last = value;
  }
  return total + current;
}
const ZONES = '(?:зон[а-я]*|район[а-я]*)';
const UNIT_DISTANCE = '(км|километр[а-я]*|метр[а-я]*|м)(?![а-я])';
const UNIT_DURATION = '(час[а-я]*|минут[а-я]*|мин)(?![а-я])';
const UNIT_MONEY = '(?:руб[а-я]*|₽|р)(?![а-я])';

function positions(text: string, expression: string) {
  return [...text.matchAll(new RegExp(expression, 'g'))];
}

function dateFor(text: string, ts: string) {
  const dates = [...new Set(text.match(/\d{4}-\d{2}-\d{2}/g) ?? [])];
  if (dates.length > 1) {
    return dates;
  }
  if (dates.length) {
    return dates;
  }
  const relatives = positions(
    text,
    '(?<![а-я])(сегодня|завтра|вчера)(?![а-я])',
  );
  const day = Date.parse(ts.slice(0, 10) + 'T00:00:00Z');
  return relatives.map((match) =>
    new Date(
      day +
        (match[1] === 'завтра' ? 1 : match[1] === 'вчера' ? -1 : 0) * 86400000,
    )
      .toISOString()
      .slice(0, 10),
  );
}

const NUMBER_RUN = new RegExp(
  `(?<![а-я0-9])(?:${WORD_PATTERN.replace('полтора|', '')})(?:\\s+(?:${WORD_PATTERN}))*(?![а-я])(?!\\s+[а-я]+(?:ый|ой|ий|ая|ое|ую)(?![а-я]))`,
  'gu',
);

/**
 * Replaces Russian number words with digits («заказ десять» → «заказ 10»).
 * The semantic classifier is trained on digits and misreads number words.
 * Ordinals («сорок пятый») and sequences that are not valid numbers stay.
 */
export function digitize(phrase: string) {
  return normalize(phrase).replace(NUMBER_RUN, (match) => {
    const value = numberOf(match);
    return Number.isFinite(value) ? String(value) : match;
  });
}

/** Extracts tool arguments from text and flags ambiguous values. */
export function extractParameters(phrase: string, ts: string) {
  const text = normalize(phrase).replace(
    /(\d)[ \u00a0](?=\d{3}(?:\D|$))/g,
    '$1',
  );
  const values: Record<string, number | string> = Object.create(null);
  const ambiguous = new Set<string>();
  const add = (fields: string[], items: (number | string)[]) => {
    const unique = [...new Set(items)].filter(
      (item) => typeof item !== 'number' || !Number.isNaN(item),
    );
    for (const name of fields) {
      if (unique.length === 1) {
        values[name] = unique[0]!;
      }
      if (unique.length > 1) {
        ambiguous.add(name);
      }
    }
  };

  const zoneIds = positions(
    text,
    `${ZONES}\\s*(?:назначения\\s*)?(?:номер\\s*|№\\s*)?${QUANTITY}(?![а-я0-9])`,
  ).map((m) => numberOf(m[1]!));
  add(['zone_id'], zoneIds);
  add(
    ['order_id'],
    positions(
      text,
      `заказ[а-я]*\\s*(?:номер\\s*|№\\s*)?${QUANTITY}(?![а-я0-9])`,
    ).map((m) => numberOf(m[1]!)),
  );
  const pair = positions(
    text,
    `${ZONES}\\s*${QUANTITY}\\s*(?:,\\s*)?(?:или|и|с|на|в)\\s*(?:в\\s+)?(?:${ZONES}\\s*)?${QUANTITY}(?![а-я0-9])`,
  );
  const bare = zoneIds.length === 0 && new RegExp(ZONES).test(text)
    ? positions(text, `${QUANTITY}\\s*(?:,\\s*)?или\\s*(?:в\\s+)?(?:${ZONES}\\s*)?${QUANTITY}(?![а-я0-9])`)
    : [];
  if (pair.length === 1 || bare.length === 1) {
    const [first, second] = (pair[0] ?? bare[0])!.slice(1, 3).map(numberOf) as [
      number,
      number,
    ];
    add(['zone_id'], [first, second]);
    add(['zone_a_id'], [first]);
    add(['zone_b_id'], [second]);
    add(['from_zone_id'], [first]);
    add(['to_zone_id'], [second]);
  } else if (zoneIds.length === 2 && /сравн|между|лучше|или/.test(text)) {
    add(['zone_a_id', 'from_zone_id'], [zoneIds[0]!]);
    add(['zone_b_id', 'to_zone_id'], [zoneIds[1]!]);
  }
  const routeFrom = positions(
    text,
    `(?:из|от)\\s+${ZONES}\\s*${QUANTITY}(?![а-я0-9])`,
  ).map((m) => numberOf(m[1]!));
  const routeTo = positions(
    text,
    `(?:в|до)\\s+${ZONES}\\s*${QUANTITY}(?![а-я0-9])`,
  ).map((m) => numberOf(m[1]!));
  const paired =
    pair.length === 1 ||
    bare.length === 1 ||
    (zoneIds.length === 2 && /сравн|между|лучше|или/.test(text));
  if (paired) {
    // from/to уже взяты из пары зон: «в районе 4 или в 9» не маршрут.
  } else if (routeFrom.length || !Object.hasOwn(values, 'from_zone_id')) {
    add(['from_zone_id'], routeFrom.length ? routeFrom : zoneIds);
  }
  if (!paired && routeTo.length) {
    add(['to_zone_id'], routeTo);
  }

  const durations = positions(
    text,
    `(?:через|спустя|до прибытия)\\s+(?:${QUANTITY}\\s*${UNIT_DURATION}|(полчаса|полтора часа|час|сутки))(?![а-я0-9])`,
  ).map((match) =>
    match[3]
      ? {полчаса: 30, 'полтора часа': 90, час: 60, сутки: 1440}[match[3]]!
      : numberOf(match[1]!) * (match[2]!.startsWith('час') ? 60 : 1),
  );
  durations.push(
    ...positions(text, `ближайш[а-я]*\\s+${QUANTITY}\\s*${UNIT_DURATION}`).map(
      (m) => numberOf(m[1]!) * (m[2]!.startsWith('час') ? 60 : 1),
    ),
  );
  add(['minutes_ahead', 'arrival_in_minutes'], durations);
  const shift = positions(
    text,
    `(?:смен[а-я]*\\s+)?(?:на|по|длительностью)\\s+${QUANTITY}\\s*час[а-я]*(?![а-я])`,
  );
  add(
    ['shift_hours'],
    [
      ...shift.map((m) => numberOf(m[1]!)),
      ...[...text.matchAll(/(двух|трех|четырех|пяти|шести|семи|восьми)часов/g)].map(
        (m) => WORDS[m[1]!]!,
      ),
    ],
  );
  const periods = positions(
    text,
    /с\s*(\d{1,2})(?::00)?\s*до\s*(\d{1,2})(?::00)?(?![:\d])/.source,
  );
  if (periods.length === 2) {
    add(['first_start_hour'], [Number(periods[0]![1])]);
    add(['first_end_hour'], [Number(periods[0]![2])]);
    add(['second_start_hour'], [Number(periods[1]![1])]);
    add(['second_end_hour'], [Number(periods[1]![2])]);
  }
  const distances = positions(
    text,
    `${QUANTITY}\\s*${UNIT_DISTANCE}(?!\\s*[/в]\\s*ч)`,
  ).map((m) => numberOf(m[1]!) * (/^(?:км|километр)/.test(m[2]!) ? 1000 : 1));
  add(['distance_m'], distances);
  const radius = positions(
    text,
    `(?:в радиусе|радиус[а-я]*|не дальше)\\s+${QUANTITY}\\s*${UNIT_DISTANCE}`,
  ).map((m) => numberOf(m[1]!) * (/^(?:км|километр)/.test(m[2]!) ? 1 : 0.001));
  const near = positions(
    text,
    `в\\s+${QUANTITY}\\s*${UNIT_DISTANCE}\\s+от`,
  ).map((m) => numberOf(m[1]!) * (/^(?:км|километр)/.test(m[2]!) ? 1 : 0.001));
  add(['radius_km'], [...radius, ...near]);
  add(
    ['speed_kmh'],
    positions(text, `${QUANTITY}\\s*(?:км/ч|километр[а-я]* в час)`).map((m) =>
      numberOf(m[1]!),
    ),
  );
  const money = positions(text, `${QUANTITY}\\s*${UNIT_MONEY}`).map((m) =>
    numberOf(m[1]!),
  );
  add(['price_rub', 'goal_rub', 'income_rub'], money);
  if (!money.length) {
    // Без единицы число считается ценой только после явного слова-маркера.
    add(
      ['price_rub'],
      positions(
        text,
        `(?:дешевле|минимум|не меньше|цен[ауы]|став[а-я]*)\\s+${QUANTITY}(?!\\s*(?:км|километр|метр|м(?![а-я])|мин|час|%|зон|район))`,
      ).map((m) => numberOf(m[1]!)),
    );
    add(
      ['price_rub'],
      positions(text, `${QUANTITY}\\s+за\\s+заказ`).map((m) => numberOf(m[1]!)),
    );
    add(
      ['income_rub'],
      positions(text, `${QUANTITY}\\s+в\\s+час`).map((m) => numberOf(m[1]!)),
    );
  }
  add(['date', 'start_date'], dateFor(text, ts));
  return {values, ambiguous};
}
