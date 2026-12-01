import type {Pool} from 'pg';
import {
  demandWindowMs,
  readAssistantDemand,
} from '../analytics/assistant-demand.js';
import {config} from '../pricing/config.js';
import {dayMs} from '../pricing/model.js';
import type {AssistantContext} from './context.js';

const zone = {
  type: 'integer',
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const speed = {type: 'integer', minimum: 5, maximum: 120, default: 25} as const;
const connection = {from_zone_id: zone, to_zone_id: zone, speed_kmh: speed};
const surrounding = {
  from_zone_id: zone,
  speed_kmh: speed,
  radius_km: {type: 'integer', minimum: 1, maximum: 50, default: 5} as const,
};

/** Schemas for the assistant's location-planning tools. */
export const locationTools = {
  get_shift_end_recommendation: {
    description:
      'Стоит ли продолжать смену? Сравнить прогноз городского спроса на ближайший час со средним за день.',
    properties: {},
    required: [],
  },
  get_relocation_recommendation: {
    description:
      'Куда переместиться для более высокого спроса по сравнению с текущей зоной?',
    properties: surrounding,
    required: ['from_zone_id'],
  },
  evaluate_stay_vs_move: {
    description:
      'Сравнить спрос в текущей и целевой зонах к расчётному времени прибытия.',
    properties: connection,
    required: ['from_zone_id', 'to_zone_id'],
  },
  get_nearest_profitable_zone: {
    description:
      'Найти ближайшую зону с высоким прогнозом спроса. Результат оценивает спрос.',
    properties: surrounding,
    required: ['from_zone_id'],
  },
  calculate_relocation_cost: {
    description:
      'Посчитать расходы на переезд в рублях по расстоянию и стоимости километра из настроек смены.',
    properties: {
      distance_m: {type: 'integer', minimum: 0, maximum: 2000000} as const,
    },
    required: ['distance_m'],
  },
  get_optimal_waiting_location: {
    description:
      'Выбрать зону для ожидания, сравнив текущую зону и зоны поблизости.',
    properties: surrounding,
    required: ['from_zone_id'],
  },
  get_zone_accessibility: {
    description:
      'Оценить время переезда между зонами по справочному расстоянию и средней скорости.',
    properties: connection,
    required: ['from_zone_id', 'to_zone_id'],
  },
};

/** Tool names dispatched by the location planner. */
export type LocationTool = keyof typeof locationTools;

/** Narrows a tool name to one handled by the location planner. */
export function isLocationTool(name: string): name is LocationTool {
  return Object.hasOwn(locationTools, name);
}

type LocationStatus =
  | 'ok'
  | 'insufficient_data'
  | 'unknown_zone'
  | 'shift_required';
function reply(status: LocationStatus, data: object) {
  return {status, data};
}
function floorWindow(time: number) {
  return Math.floor(time / demandWindowMs) * demandWindowMs;
}
function round(value: number) {
  return Math.round(value * 100) / 100;
}

function travel(distanceKm: number, speedKmh: number, rate: number | null) {
  return {
    distance_km: distanceKm,
    speed_kmh: speedKmh,
    estimated_minutes: Math.ceil((distanceKm / speedKmh) * 60),
    estimated_cost_rub:
      distanceKm === 0 ? 0 : rate === null ? null : round(distanceKm * rate),
    estimate_method: 'zone_distance_average_speed',
  };
}

async function zoneConnections(pool: Pool, from: number, to?: number) {
  const ids = to === undefined ? [String(from)] : [String(from), String(to)];
  const {rows} = await pool.query<{
    zone_a: string;
    zone_b: string;
    distance_km: number | null;
    known: boolean;
  }>(
    `
    SELECT zone_a, zone_b, distance_km, true AS known
    FROM pricing.zone_distances WHERE zone_a = $1 OR zone_b = $1
    UNION ALL
    SELECT id, id, NULL, (
      EXISTS (SELECT 1 FROM pricing.zone_distances WHERE zone_a = id OR zone_b = id)
      OR EXISTS (SELECT 1 FROM pricing.recommendation_demand WHERE zone = id)
    )
    FROM unnest($2::text[]) AS ids(id)
  `,
    [String(from), ids],
  );
  const distances = new Map<number, number>();
  const unknownIds = [
    ...new Set(
      rows.filter((row) => !row.known).map((row) => Number(row.zone_a)),
    ),
  ];
  for (const {zone_a, zone_b, distance_km} of rows) {
    const other = zone_a === String(from) ? zone_b : zone_a;
    if (
      distance_km !== null &&
      /^(0|[1-9]\d*)$/.test(other) &&
      Number.isSafeInteger(Number(other))
    ) {
      distances.set(Number(other), distance_km);
    }
  }
  return {distances, unknownIds};
}

async function shiftEndRecommendation(pool: Pool, now: number) {
  const start = Math.ceil(now / demandWindowMs) * demandWindowMs;
  const day = Math.floor(start / dayMs) * dayMs;
  const endDay = Math.floor((start + demandWindowMs) / dayMs) * dayMs;
  const starts = Array.from(
    {length: (endDay + dayMs - day) / demandWindowMs},
    (_, i) => day + i * demandWindowMs,
  );
  const forecast = await readAssistantDemand(pool, now, starts, {
    cityOnly: true,
    allowQuiet: true,
  });
  if (!forecast) {
    return reply('insufficient_data', {});
  }
  const index = (start - day) / demandWindowMs;
  const windows = forecast.windows.slice(index, index + 2);
  const expected = windows.some(
    (window) => window.city_expected_orders === null,
  )
    ? null
    : windows.reduce((sum, window) => sum + window.city_expected_orders!, 0);
  const windowsPerDay = dayMs / demandWindowMs;
  const average = windows.reduce((sum, _, i) => {
    const dayIndex = Math.floor((index + i) / windowsPerDay) * windowsPerDay;
    const dayWindows = forecast.windows.slice(
      dayIndex,
      dayIndex + windowsPerDay,
    );
    return (
      sum +
      dayWindows.reduce(
        (total, window) => total + (window.city_expected_orders ?? 0),
        0,
      ) /
        windowsPerDay
    );
  }, 0);
  const ratio = expected === null || average === 0 ? null : expected / average;
  const [, low, high] = config.demandRatios;
  const recommendation =
    ratio === null
      ? null
      : ratio < low!
        ? 'end_shift'
        : ratio >= high!
          ? 'continue_shift'
          : 'neutral';
  return reply(ratio === null ? 'insufficient_data' : 'ok', {
    source: forecast.source,
    history_cutoff: forecast.history_cutoff,
    basis: 'city_demand',
    starts_at: windows[0]!.starts_at,
    ends_at: windows[1]!.ends_at,
    expected_orders: expected,
    typical_orders_per_hour: average || null,
    demand_ratio: ratio,
    recommendation,
  });
}

/** Runs a location-planning query for the current assistant context. */
export async function callLocationTool(
  pool: Pool,
  context: AssistantContext,
  name: LocationTool,
  args: Record<string, unknown>,
  now: number,
) {
  if (name === 'get_shift_end_recommendation') {
    return shiftEndRecommendation(pool, now);
  }

  const rate = context.economics?.costPerKm ?? null;
  if (name === 'calculate_relocation_cost') {
    const distanceKm = Number(args.distance_m) / 1000;
    const data = {distance_km: distanceKm, cost_per_km_rub: rate};
    if (!context.active) {
      return reply('shift_required', data);
    }
    if (distanceKm > 0 && rate === null) {
      return reply('insufficient_data', data);
    }
    return reply('ok', {
      ...data,
      estimated_cost_rub: round(distanceKm * (rate ?? 0)),
    });
  }

  const from = Number(args.from_zone_id);
  const to =
    args.to_zone_id === undefined ? undefined : Number(args.to_zone_id);
  const speedKmh = Number(args.speed_kmh ?? 25);
  const data = {
    from_zone_id: from,
    ...(to === undefined ? {} : {to_zone_id: to}),
  };
  const {distances, unknownIds} = await zoneConnections(pool, from, to);
  if (unknownIds.length) {
    return reply('unknown_zone', {...data, unknown_zone_ids: unknownIds});
  }
  const directKm =
    to === from ? 0 : to === undefined ? undefined : distances.get(to);
  if (to !== undefined && directKm === undefined) {
    return reply('insufficient_data', data);
  }
  if (name === 'get_zone_accessibility') {
    return reply('ok', {...data, ...travel(directKm!, speedKmh, rate)});
  }

  const radius = Number(args.radius_km ?? 5);
  const candidates =
    to === undefined
      ? [...distances].filter(
          ([id, distance]) =>
            id !== from &&
            distance <= radius &&
            !context.filters.excluded_zones.includes(id),
        )
      : [[to, directKm!] as const];
  const trips = candidates.map(([id, distance]) => {
    const movement = travel(distance, speedKmh, rate);
    return {
      id,
      arrival: floorWindow(now + movement.estimated_minutes * 60_000),
      movement,
    };
  });

  const current = floorWindow(now);
  const zoneIdsByStart = new Map<number, number[]>([[current, [from]]]);
  for (const {id, arrival} of trips) {
    const existing = zoneIdsByStart.get(arrival) ?? [from];
    if (!existing.includes(id)) {
      existing.push(id);
    }
    zoneIdsByStart.set(arrival, existing);
  }
  const starts = [...zoneIdsByStart.keys()];
  const forecast = await readAssistantDemand(pool, now, starts, {
    zoneIdsByStart,
  });
  if (!forecast) {
    return reply('insufficient_data', data);
  }
  const metadata = {
    ...data,
    source: forecast.source,
    history_cutoff: forecast.history_cutoff,
    basis: 'forecast_demand',
  };
  const windows = new Map(
    starts.map((start, index) => [start, forecast.windows[index]!]),
  );
  const options = trips.map(({id, arrival, movement}) => {
    const window = windows.get(arrival)!;
    const stay = window.zones.find((zone) => zone.zone_id === from)!;
    const target = window.zones.find((zone) => zone.zone_id === id)!;
    const change =
      stay.expected_orders === null || target.expected_orders === null
        ? null
        : target.expected_orders - stay.expected_orders;
    return {
      zone_id: id,
      ...movement,
      starts_at: window.starts_at,
      ends_at: window.ends_at,
      observation_days: window.observation_days,
      stay_expected_orders: stay.expected_orders,
      target_expected_orders: target.expected_orders,
      target_demand_level: target.level,
      confidence:
        stay.confidence === 'INSUFFICIENT' ||
        target.confidence === 'INSUFFICIENT'
          ? 'INSUFFICIENT'
          : stay.confidence === 'LOW' || target.confidence === 'LOW'
            ? 'LOW'
            : 'MEDIUM',
      change_in_expected_orders: change,
    };
  });

  if (name === 'evaluate_stay_vs_move') {
    const option = options[0]!;
    const change = option.change_in_expected_orders;
    return reply(change === null ? 'insufficient_data' : 'ok', {
      ...metadata,
      ...option,
      recommendation: change === null ? null : change > 0 ? 'move' : 'stay',
    });
  }

  const currentDemand = windows.get(current)!.zones[0]!;
  const nearest = name === 'get_nearest_profitable_zone';
  const ranked = options
    .filter(
      (option) =>
        (option.change_in_expected_orders ?? 0) > 0 &&
        (!nearest ||
          option.target_demand_level === 'HIGH' ||
          option.target_demand_level === 'VERY_HIGH'),
    )
    .sort(
      (a, b) =>
        (nearest ? a.distance_km - b.distance_km : 0) ||
        b.change_in_expected_orders! - a.change_in_expected_orders! ||
        a.distance_km - b.distance_km ||
        a.zone_id - b.zone_id,
    )
    .slice(0, 5);
  const coverage =
    options.some((option) => option.change_in_expected_orders !== null) ||
    (options.length === 0 && currentDemand.expected_orders !== null);
  const result = {...metadata, radius_km: radius, zones: ranked};
  if (name === 'get_optimal_waiting_location') {
    const recommendedZone = ranked[0]?.zone_id ?? (coverage ? from : null);
    return reply(coverage ? 'ok' : 'insufficient_data', {
      ...result,
      recommended_zone_id: recommendedZone,
      recommendation:
        recommendedZone === null
          ? null
          : recommendedZone === from
            ? 'stay'
            : 'move',
    });
  }
  return reply(coverage ? 'ok' : 'insufficient_data', {
    ...result,
    zone: ranked[0] ?? null,
  });
}
