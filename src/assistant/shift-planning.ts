import type {Pool} from 'pg';
import {dayMs} from '../pricing/model.js';
import {
  demandWindowMs,
  readAssistantDemand,
} from '../analytics/assistant-demand.js';
import {InvalidInput} from './input.js';

const HOUR_MS = 2 * demandWindowMs;
const WINDOWS_PER_DAY = dayMs / demandWindowMs;
const hour = {type: 'integer', minimum: 0, maximum: 24} as const;
const dateArg = {
  type: 'string',
  minLength: 10,
  maxLength: 10,
  description: 'Дата по часам симулятора в формате YYYY-MM-DD.',
} as const;
const shiftHours = {
  type: 'integer',
  minimum: 1,
  maximum: 24,
  default: 4,
} as const;

/** Schemas for the assistant's shift-planning tools. */
export const shiftTools = {
  get_best_shift_time: {
    description:
      'Когда лучше выйти на смену? По умолчанию поиск в ближайшие 24 часа, с датой — в указанный день.',
    properties: {date: dateArg},
  },
  get_best_shift_start_area: {
    description:
      'С какой зоны лучше начать в указанное время? По умолчанию в текущем получасе.',
    properties: {
      minutes_ahead: {
        type: 'integer',
        minimum: 0,
        maximum: 1440,
        default: 0,
      } as const,
    },
  },
  get_shift_plan: {
    description:
      'Предложить время старта, стартовую зону и перерыв для смены заданной длительности. По умолчанию сегодня.',
    properties: {date: dateArg, shift_hours: shiftHours},
  },
  get_best_break_time: {
    description:
      'Найти самые тихие 30 минут для перерыва в оставшееся время дня или на указанную дату.',
    properties: {date: dateArg},
  },
  get_best_working_hours: {
    description:
      'Показать пять календарных часов с максимальным ожидаемым спросом. По умолчанию сегодня.',
    properties: {date: dateArg},
  },
  compare_shift_periods: {
    description:
      'Сравнить ожидаемый спрос в час в двух интервалах дня. По умолчанию утро 06:00–12:00 и вечер 18:00–24:00.',
    properties: {
      date: dateArg,
      first_start_hour: {...hour, default: 6},
      first_end_hour: {...hour, default: 12},
      second_start_hour: {...hour, default: 18},
      second_end_hour: {...hour, default: 24},
    },
  },
  get_work_schedule: {
    description:
      'Предложить время смены на каждый из семи дней. По умолчанию первый день — завтра.',
    properties: {start_date: dateArg, shift_hours: shiftHours},
  },
  get_best_working_days: {
    description:
      'Сравнить дни недели по историческому числу заказов по городу.',
    properties: {},
  },
};

/** Tool names dispatched by the shift planner. */
export type ShiftTool = keyof typeof shiftTools;

/** Narrows a tool name to one handled by the shift planner. */
export function isShiftTool(name: string): name is ShiftTool {
  return Object.hasOwn(shiftTools, name);
}

/** Validates a calendar date before it is used for shift planning. */
export function readCalendarDate(date: string) {
  const parsed = Date.parse(date + 'T00:00:00.000Z');
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    date.startsWith('0000-') ||
    !Number.isFinite(parsed) ||
    new Date(parsed).toISOString().slice(0, 10) !== date
  ) {
    throw new InvalidInput('Ожидается календарная дата YYYY-MM-DD');
  }
  return parsed;
}

type Forecast = NonNullable<Awaited<ReturnType<typeof readAssistantDemand>>>;
type Window = Forecast['windows'][number];
function dateOf(time: number) {
  return new Date(time).toISOString().slice(0, 10);
}

function startsBetween(start: number, end: number) {
  return Array.from(
    {length: Math.max(0, (end - start) / demandWindowMs)},
    (_, i) => start + i * demandWindowMs,
  );
}

function summarize(windows: Window[]) {
  const first = windows[0]!;
  const last = windows.at(-1)!;
  return {
    starts_at: first.starts_at,
    ends_at: last.ends_at,
    observation_days: first.observation_days,
    city_expected_orders: windows.every(
      (window) => window.city_expected_orders !== null,
    )
      ? windows.reduce((sum, window) => sum + window.city_expected_orders!, 0)
      : null,
    confidence: windows.some((window) => window.confidence === 'INSUFFICIENT')
      ? 'INSUFFICIENT'
      : windows.some((window) => window.confidence === 'LOW')
        ? 'LOW'
        : 'MEDIUM',
  };
}

function bestShift(windows: Window[], length: number) {
  const candidates = windows
    .slice(0, Math.max(0, windows.length - length + 1))
    .map((_, index) => ({
      index,
      period: summarize(windows.slice(index, index + length)),
    }))
    .filter((candidate) => (candidate.period.city_expected_orders ?? 0) > 0)
    .sort(
      (a, b) => b.period.city_expected_orders! - a.period.city_expected_orders!,
    );
  return candidates[0];
}

function bestZone(window: Window) {
  const zones = window.zones
    .filter((zone) => zone.score !== null)
    .sort((a, b) => b.score! - a.score! || a.zone_id - b.zone_id);
  if (!zones[0]) {
    return null;
  }
  const {known: _known, ...zone} = zones[0];
  return zone;
}

function outcome(data: object, available = true) {
  return {
    status: available ? ('ok' as const) : ('insufficient_data' as const),
    data,
  };
}

/** Answers shift-planning questions using forecast demand windows. */
export async function planShiftTool(
  pool: Pool,
  name: ShiftTool,
  args: Record<string, unknown>,
  now: number,
) {
  const today = Math.floor(now / dayMs) * dayMs;
  const nextWindow = Math.ceil(now / demandWindowMs) * demandWindowMs;
  const requestedDate = args.date ?? args.start_date;
  const day =
    requestedDate === undefined
      ? today + (name === 'get_work_schedule' ? dayMs : 0)
      : readCalendarDate(String(requestedDate));
  const shiftLength = Number(args.shift_hours ?? 4) * 2;

  if (name === 'get_best_shift_start_area') {
    const start =
      Math.floor(
        (now + Number(args.minutes_ahead ?? 0) * 60_000) / demandWindowMs,
      ) * demandWindowMs;
    const forecast = await readAssistantDemand(pool, now, [start]);
    if (!forecast) {
      return null;
    }
    const window = forecast.windows[0]!;
    const zone = bestZone(window);
    return outcome(
      {
        source: forecast.source,
        history_cutoff: forecast.history_cutoff,
        starts_at: window.starts_at,
        ends_at: window.ends_at,
        observation_days: window.observation_days,
        zone,
      },
      zone !== null,
    );
  }

  const upcoming =
    name === 'get_best_shift_time' ||
    name === 'get_best_break_time' ||
    name === 'get_shift_plan' ||
    name === 'get_work_schedule';
  if (upcoming && day < today) {
    throw new InvalidInput('Выберите текущую или будущую дату');
  }
  const first = upcoming && day === today ? nextWindow : day;
  const dayCount =
    name === 'get_work_schedule' || name === 'get_best_working_days' ? 7 : 1;
  const end =
    name === 'get_best_shift_time' && requestedDate === undefined
      ? first + dayMs
      : day + dayCount * dayMs;
  const starts = startsBetween(first, end);
  if (!starts.length) {
    return outcome({date: dateOf(day)}, false);
  }

  const periods = [
    [Number(args.first_start_hour ?? 6), Number(args.first_end_hour ?? 12)],
    [Number(args.second_start_hour ?? 18), Number(args.second_end_hour ?? 24)],
  ] as const;
  if (
    name === 'compare_shift_periods' &&
    periods.some(([start, finish]) => start >= finish)
  ) {
    throw new InvalidInput('Начало периода должно быть раньше окончания');
  }
  const forecast = await readAssistantDemand(pool, now, starts, {
    allowQuiet: name !== 'get_best_shift_time',
    byWeekday: name === 'get_best_working_days',
    cityOnly: true,
  });
  if (!forecast) {
    return null;
  }
  const {source, history_cutoff, windows} = forecast;
  const meta = {source, history_cutoff};
  const dayData = {...meta, date: dateOf(day)};

  if (name === 'get_best_shift_time' || name === 'get_best_break_time') {
    const quiet = name === 'get_best_break_time';
    const selected = windows
      .filter((window) => window.city_expected_orders !== null)
      .sort(
        (a, b) =>
          (a.city_expected_orders! - b.city_expected_orders!) *
          (quiet ? 1 : -1),
      )[0];
    return selected
      ? outcome({...meta, ...summarize([selected])})
      : outcome(dayData, false);
  }
  if (name === 'get_best_working_hours') {
    const hours = Array.from({length: 24}, (_, index) =>
      summarize(windows.slice(index * 2, index * 2 + 2)),
    )
      .filter((period) => (period.city_expected_orders ?? 0) > 0)
      .sort((a, b) => b.city_expected_orders! - a.city_expected_orders!)
      .slice(0, 5);
    return outcome({...dayData, hours}, hours.length > 0);
  }
  if (name === 'compare_shift_periods') {
    const [firstPeriod, secondPeriod] = periods.map(([start, finish]) => {
      const period = summarize(windows.slice(start * 2, finish * 2));
      return {
        ...period,
        expected_orders_per_hour:
          period.city_expected_orders === null
            ? null
            : period.city_expected_orders / (finish - start),
      };
    });
    const a = firstPeriod!.expected_orders_per_hour;
    const b = secondPeriod!.expected_orders_per_hour;
    const comparable = a !== null && b !== null;
    const winner = !comparable
      ? null
      : a === b
        ? 'tie'
        : a > b
          ? 'first'
          : 'second';
    return outcome(
      {...dayData, first: firstPeriod, second: secondPeriod, winner},
      comparable,
    );
  }
  if (name === 'get_best_working_days') {
    const days = Array.from({length: 7}, (_, i) => {
      const date = day + i * dayMs;
      return {
        weekday: ((new Date(date).getUTCDay() + 6) % 7) + 1,
        ...summarize(
          windows.slice(i * WINDOWS_PER_DAY, (i + 1) * WINDOWS_PER_DAY),
        ),
      };
    }).sort(
      (a, b) =>
        (b.city_expected_orders ?? -1) - (a.city_expected_orders ?? -1) ||
        a.weekday - b.weekday,
    );
    return outcome(
      {...meta, days},
      days.some((item) => item.city_expected_orders !== null),
    );
  }
  if (name === 'get_work_schedule') {
    const days = Array.from({length: 7}, (_, i) => {
      const date = day + i * dayMs;
      const dayWindows = windows.filter(
        (window) => window.starts_at.slice(0, 10) === dateOf(date),
      );
      return {
        date: dateOf(date),
        shift: bestShift(dayWindows, shiftLength)?.period ?? null,
      };
    });
    return outcome(
      {...meta, days},
      days.some((item) => item.shift !== null),
    );
  }

  const selection = bestShift(windows, shiftLength);
  if (!selection) {
    return outcome(dayData, false);
  }
  const startTime = Date.parse(selection.period.starts_at);
  const zoneForecast = await readAssistantDemand(pool, now, [startTime]);
  const zone =
    zoneForecast?.revision === forecast.revision
      ? bestZone(zoneForecast.windows[0]!)
      : null;
  const breakWindow = windows
    .slice(selection.index + 1, selection.index + shiftLength - 1)
    .filter((window) => window.city_expected_orders !== null)
    .sort((a, b) => a.city_expected_orders! - b.city_expected_orders!)[0];
  return outcome({
    ...dayData,
    shift: selection.period,
    start_zone: zone,
    break: breakWindow ? summarize([breakWindow]) : null,
  });
}
