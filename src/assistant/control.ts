import type {Pool} from 'pg';
import {
  demandWindowMs,
  readAssistantDemand,
} from '../analytics/assistant-demand.js';
import type {ZoneDistance} from '../analytics/types.js';
import {layoutZones} from '../dashboard/zone-layout.js';
import {RequestError} from '../domain/request.js';
import type {Actor} from '../domain/request.js';
import {refreshSessions} from '../server/session.js';
import {changeShift} from '../shifts.js';
import {stopReplay} from '../server/replay-http.js';
import {endReplayShift, startReplayShift} from './replay-shift.js';
import {defaultFilters} from './context.js';
import type {AssistantContext, WireReply} from './context.js';
import {DriverNotSelected, InvalidInput} from './input.js';

const zone = {
  type: 'integer',
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const limit = {type: 'integer', minimum: 0, maximum: 2147483647} as const;

/** Schemas for assistant tools that inspect or modify session state. */
export const controlTools = {
  set_minimum_order_price: {
    description: 'Установить минимальную цену заказа для показа, в рублях.',
    properties: {price_rub: limit},
    required: ['price_rub'],
  },
  set_max_pickup_distance: {
    description: 'Установить максимальную дистанцию подачи, в метрах.',
    properties: {distance_m: limit},
    required: ['distance_m'],
  },
  set_target_hourly_income: {
    description:
      'Задать целевой чистый доход в час для расчёта ставок в текущей смене.',
    properties: {income_rub: {...limit, maximum: 10_000_000}},
    required: ['income_rub'],
  },
  exclude_area: {
    description:
      'Исключить указанную зону назначения из рекомендаций текущей смены.',
    properties: {zone_id: zone},
    required: ['zone_id'],
  },
  include_area: {
    description:
      'Вернуть ранее исключённую зону назначения в рекомендации текущей смены.',
    properties: {zone_id: zone},
    required: ['zone_id'],
  },
  reset_filters: {
    description:
      'Сбросить фильтры заказов: минимальную цену, дистанцию подачи и исключённые зоны.',
    properties: {},
    required: [],
  },
  get_filters: {
    description:
      'Какие фильтры заказов сейчас действуют: цена, подача и исключённые зоны?',
    properties: {},
    required: [],
  },
  show_demand_heatmap: {
    description:
      'Показать карту исторического прогноза спроса по зонам в текущем получасовом окне.',
    properties: {},
    required: [],
  },
  show_profitable_zones: {
    description:
      'Показать на карте до пяти перспективных зон с высоким прогнозом спроса.',
    properties: {},
    required: [],
  },
  start_shift: {
    description:
      'Начать зарегистрированную смену Buddee для авторизованного водителя.',
    properties: {},
    required: [],
  },
  end_shift: {
    description:
      'Завершить зарегистрированную смену Buddee для авторизованного водителя.',
    properties: {},
    required: [],
  },
};

/** Tool names dispatched by the session controller. */
export type ControlTool = keyof typeof controlTools;

/** Narrows a tool name to one handled by the session controller. */
export function isControlTool(name: string): name is ControlTool {
  return Object.hasOwn(controlTools, name);
}

type ControlStatus =
  | 'ok'
  | 'insufficient_data'
  | 'shift_required'
  | 'unauthorized'
  | 'driver_busy'
  | 'forbidden';
function result(
  status: ControlStatus,
  data?: object,
  event?: WireReply,
  message?: string,
) {
  return {status, data, event, message};
}

let cachedLayout:
  | {pool: Pool; key: string; points: ReturnType<typeof layoutZones>}
  | undefined;

async function readMapLayout(pool: Pool, revision: string, zoneIds: number[]) {
  const zones = zoneIds.map(String).sort();
  const key = JSON.stringify([revision, zones]);
  if (cachedLayout?.pool === pool && cachedLayout.key === key) {
    return cachedLayout.points;
  }
  const {rows} = await pool.query<ZoneDistance>(
    `
    SELECT zone_a, zone_b, distance_km FROM pricing.zone_distances
    WHERE zone_a = ANY($1::text[]) AND zone_b = ANY($1::text[]) AND zone_a <> zone_b
  `,
    [zones],
  );
  const points = layoutZones([
    ...rows,
    ...zones.map((zone) => ({zone_a: zone, zone_b: zone, distance_km: 0})),
  ]);
  cachedLayout = {pool, key, points};
  return points;
}

/** Dispatches a tool that inspects or changes driver session state. */
export async function callControlTool(
  pool: Pool,
  context: AssistantContext,
  actor: Actor | undefined,
  name: ControlTool,
  args: Record<string, unknown>,
  now: number,
) {
  if (name === 'show_demand_heatmap' || name === 'show_profitable_zones') {
    const start = Math.floor(now / demandWindowMs) * demandWindowMs;
    const forecast = await readAssistantDemand(pool, now, [start]);
    if (!forecast) {
      return result('insufficient_data');
    }
    const window = forecast.windows[0]!;
    const knownDemand = window.zones.filter((zone) => zone.score !== null);
    if (!knownDemand.length) {
      return result('insufficient_data');
    }
    const heatmap = name === 'show_demand_heatmap';
    const display = heatmap
      ? knownDemand
      : knownDemand
          .filter(
            (zone) =>
              !context.filters.excluded_zones.includes(zone.zone_id) &&
              (zone.level === 'HIGH' || zone.level === 'VERY_HIGH'),
          )
          .sort((a, b) => b.score! - a.score! || a.zone_id - b.zone_id)
          .slice(0, 5);
    const data = {
      view: heatmap ? 'demand_heatmap' : 'profitable_zones',
      basis: 'forecast_demand',
      layout: await readMapLayout(
        pool,
        forecast.revision,
        window.zones.map((zone) => zone.zone_id),
      ),
      source: forecast.source,
      history_cutoff: forecast.history_cutoff,
      starts_at: window.starts_at,
      ends_at: window.ends_at,
      observation_days: window.observation_days,
      zones: display.map(({known: _known, ...zone}) => zone),
    };
    return result('ok', data, {type: 'map_display', payload: data});
  }

  if (name === 'start_shift' || name === 'end_shift') {
    if (actor?.role !== 'driver') {
      return result('unauthorized');
    }
    const active = name === 'start_shift';
    if (actor.historical) {
      // Смена исторического водителя — это прогон в симуляторе.
      const status = await (active ? startReplayShift(actor) : endReplayShift(actor))
        .catch((error: unknown) => {
          if (error instanceof DriverNotSelected) return 'not_selected' as const;
          throw error;
        });
      if (status !== 'ok') {
        return result(
          status === 'unavailable' ? 'insufficient_data'
            : status === 'busy' ? 'driver_busy' : 'forbidden',
          undefined,
          undefined,
          status === 'unavailable'
            ? 'Симулятор недоступен'
            : status === 'busy'
              ? 'Смена уже запускается, попробуйте ещё раз'
              : 'Смена этого водителя не выбрана в симуляторе',
        );
      }
      if (active) {
        context.reset();
        context.active = true;
      } else {
        context.reset();
      }
      return result('ok', {active}, {
        type: 'state_sync',
        payload: {shift_active: active},
      });
    }
    try {
      await changeShift(pool, actor, active);
      if (!active) await stopReplay();
    } catch (error) {
      if (
        error instanceof RequestError &&
        (error.code === 'driver_busy' || error.code === 'forbidden')
      ) {
        return result(
          error.code,
          undefined,
          undefined,
          error.code === 'driver_busy'
            ? 'Сначала завершите назначенный заказ'
            : 'Этому водителю недоступно изменение смены',
        );
      }
      throw error;
    }
    if (active) {
      context.active = true;
    } else {
      context.reset();
    }
    refreshSessions();
    const data = {active};
    return result('ok', data, {
      type: 'state_sync',
      payload: {shift_active: active},
    });
  }

  if (!context.active) {
    return result('shift_required');
  }
  if (name === 'set_target_hourly_income') {
    const income = Number(args.income_rub);
    context.targetHourlyIncome = income;
    if (context.economics) {
      context.economics = {...context.economics, targetHourlyIncome: income};
    }
    const data = {
      target_hourly_income_rub: income,
      pricing_ready: context.economics !== null,
    };
    return result('ok', data, {type: 'state_sync', payload: data});
  }
  if (name === 'set_minimum_order_price') {
    context.filters = {...context.filters, min_price: Number(args.price_rub)};
  }
  if (name === 'set_max_pickup_distance') {
    context.filters = {
      ...context.filters,
      max_pickup_m: Number(args.distance_m),
    };
  }
  if (name === 'reset_filters') {
    context.filters = defaultFilters();
  }
  if (name === 'include_area') {
    const zoneId = Number(args.zone_id);
    context.filters = {
      ...context.filters,
      excluded_zones: context.filters.excluded_zones.filter(
        (id) => id !== zoneId,
      ),
    };
  }
  if (name === 'exclude_area') {
    const zoneId = Number(args.zone_id);
    if (!context.filters.excluded_zones.includes(zoneId)) {
      if (context.filters.excluded_zones.length >= 100) {
        throw new InvalidInput('Можно исключить не более 100 зон');
      }
      context.filters = {
        ...context.filters,
        excluded_zones: [...context.filters.excluded_zones, zoneId],
      };
    }
  }
  const data = {filters: context.filters};
  const message =
    name === 'exclude_area'
      ? `Зона ${args.zone_id} исключена из фильтра заказов.`
      : undefined;
  return result('ok', data, {type: 'state_sync', payload: data}, message);
}

/** Identifies commands whose successful replies are cached for retries. */
export function isControlMutation(name: unknown) {
  return (
    typeof name === 'string' &&
    isControlTool(name) &&
    name !== 'show_demand_heatmap' &&
    name !== 'show_profitable_zones' &&
    name !== 'get_filters'
  );
}
