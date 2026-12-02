import {
  demandWindowMs,
  readAreaActivity,
  readAssistantDemand,
} from '../analytics/assistant-demand.js';
import {calculateEconomics, dayMs} from '../pricing/model.js';
import {InvalidPricingInput} from '../pricing/recommendation-input.js';
import type {Actor} from '../domain/request.js';
import {pool} from '../server/database.js';
import {callControlTool, controlTools, isControlTool} from './control.js';
import type {ControlTool} from './control.js';
import type {AssistantContext, WireReply} from './context.js';
import {
  priceAssistantOrder,
  recommendAssistantOrder,
  toPricingOrder,
} from './evaluate.js';
import {integer, InvalidInput, record} from './input.js';
import {
  isShiftTool,
  planShiftTool,
  readCalendarDate,
  shiftTools,
} from './shift-planning.js';
import type {ShiftTool} from './shift-planning.js';
import {
  callLocationTool,
  isLocationTool,
  locationTools,
} from './location-planning.js';
import type {LocationTool} from './location-planning.js';
import {formatLlmToolMessage} from './llm-tool-messages.js';
import {readOrderStrategy} from './strategy.js';
import {
  readDriverPerformance,
  readDriverStatistics,
  readShiftSummary,
  roundMoney,
} from './statistics.js';

interface IntegerArgument {
  type: 'integer';
  minimum: number;
  maximum: number;
  default?: number;
}
interface StringArgument {
  type: 'string';
  minLength: number;
  maxLength: number;
  description: string;
}
const zoneId = {
  type: 'integer',
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const orderId = {...zoneId, minimum: 1};
const minutes = {...zoneId, maximum: 1440};
const timeZone = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  description: 'Часовой пояс IANA, например Europe/Moscow.',
} as const;

function tool(
  description: string,
  properties: Record<string, IntegerArgument | StringArgument> = {},
  required: string[] = [],
) {
  return {
    description,
    parameters: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
  };
}

const orderTools = {
  get_recommended_price: tool('Какую цену предложить за доступный заказ?', {
    order_id: orderId,
  }),
  get_minimum_price: tool(
    'За какую минимальную цену стоит ехать с учётом расходов и целевого дохода?',
    {order_id: orderId},
  ),
  calculate_trip_profit: tool(
    'Какой чистый доход принесёт доступный заказ по цене пассажира?',
    {order_id: orderId},
  ),
  calculate_hourly_income: tool(
    'Какой чистый доход в час принесёт заказ по цене пассажира с учётом времени подачи?',
    {order_id: orderId},
  ),
  evaluate_order: tool('Выгоден ли доступный заказ по цене пассажира?', {
    order_id: orderId,
  }),
  get_market_price: tool(
    'Сколько обычно стоит такая поездка? Медианная цена исторических аналогов.',
    {order_id: orderId},
  ),
  get_price_range: tool(
    'Какой исторический диапазон цен P25–P75 у похожих поездок?',
    {order_id: orderId},
  ),
  get_price_per_km: tool(
    'Сколько рублей за километр поездки выходит по цене пассажира? Расстояние подачи исключено.',
    {order_id: orderId},
  ),
  get_pickup_cost: tool(
    'Сколько стоит подача по настроенной стоимости километра?',
    {order_id: orderId},
  ),
  get_price_strategy: tool(
    'Предложить ценовую стратегию по аналогам и целевой доходности. По умолчанию сравнивает цену пассажира.',
    {
      order_id: orderId,
      price_rub: {type: 'integer', minimum: 1, maximum: 2147483647},
    },
  ),
  get_price_competitiveness: tool(
    'Как предложенная водителем цена соотносится с историческим диапазоном P25–P75?',
    {
      order_id: orderId,
      price_rub: {type: 'integer', minimum: 1, maximum: 2147483647},
    },
    ['price_rub'],
  ),
};

const statisticsTools = {
  get_driver_statistics: tool(
    'Сколько водитель сегодня заработал на завершённых заказах Buddee?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_today_income: tool(
    'Сколько водитель сегодня заработал на завершённых заказах Buddee до вычета расходов?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_average_order_price: tool(
    'Какова средняя финальная цена завершённых заказов водителя Buddee за сегодня?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_income_per_hour: tool(
    'Какова сегодняшняя валовая выручка за час зарегистрированной смены?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_daily_goal_progress: tool(
    'Сколько осталось до дневной цели по валовой выручке?',
    {
      time_zone: timeZone,
      goal_rub: {type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER},
    },
    ['time_zone', 'goal_rub'],
  ),
  compare_driver_performance: tool(
    'Как отличаются показатели водителя за сегодня и вчера?',
    {time_zone: timeZone},
    ['time_zone'],
  ),
  get_shift_summary: tool(
    'Подвести итоги активной или последней завершённой смены Buddee.',
    {time_zone: timeZone},
    ['time_zone'],
  ),
};

type StatisticsTool = keyof typeof statisticsTools;

function isStatisticsTool(name: string): name is StatisticsTool {
  return Object.hasOwn(statisticsTools, name);
}

const strategyTools = {
  get_optimal_pickup_distance: tool(
    'Сравнить историческую чистую доходность по дистанции подачи.',
  ),
  get_optimal_trip_distance: tool(
    'Сравнить чистую доходность коротких, средних и длинных поездок.',
  ),
  get_best_order_types: tool(
    'Сравнить типы заказов по сочетанию дистанции подачи и длины поездки.',
  ),
};

type StrategyTool = keyof typeof strategyTools;
function isStrategyTool(name: string): name is StrategyTool {
  return Object.hasOwn(strategyTools, name);
}

const tools = {
  ...orderTools,
  ...statisticsTools,
  ...strategyTools,
  ...(Object.fromEntries(
    Object.entries(controlTools).map(
      ([name, {description, properties, required}]) => [
        name,
        tool(description, properties, required),
      ],
    ),
  ) as Record<ControlTool, ReturnType<typeof tool>>),
  ...(Object.fromEntries(
    Object.entries(locationTools).map(
      ([name, {description, properties, required}]) => [
        name,
        tool(description, properties, required),
      ],
    ),
  ) as Record<LocationTool, ReturnType<typeof tool>>),
  ...(Object.fromEntries(
    Object.entries(shiftTools).map(([name, {description, properties}]) => [
      name,
      tool(description, properties),
    ]),
  ) as Record<ShiftTool, ReturnType<typeof tool>>),
  get_best_demand_zones: tool(
    'Куда сейчас лучше поехать? До пяти зон по прогнозу спроса.',
  ),
  get_nearby_hotspots: tool(
    'Где поблизости ожидается высокий спрос? Нужна текущая зона водителя.',
    {
      zone_id: zoneId,
      radius_km: {type: 'integer', minimum: 1, maximum: 50, default: 5},
    },
    ['zone_id'],
  ),
  get_demand_trend: tool(
    'Растёт или падает спрос? Сравнение текущего и следующего получаса по городу.',
  ),
  get_low_demand_zones: tool('В каких зонах сейчас ожидается низкий спрос?'),
  get_next_demand_peak: tool(
    'Когда следующий пик спроса по городу в ближайшие 24 часа?',
  ),
  get_popular_destinations: tool(
    'Куда сейчас чаще всего ездят по историческому прогнозу числа высадок?',
  ),
  get_area_activity_history: tool(
    'Сколько заказов было в зоне за указанную дату? По умолчанию вчера по часам симулятора.',
    {
      zone_id: zoneId,
      date: {
        type: 'string',
        minLength: 10,
        maxLength: 10,
        description: 'Дата по часам симулятора в формате YYYY-MM-DD.',
      },
    },
    ['zone_id'],
  ),
  get_area_demand: tool(
    'Много ли заказов в заданной зоне сейчас?',
    {zone_id: zoneId},
    ['zone_id'],
  ),
  get_demand_forecast: tool('Где будет спрос через заданное время?', {
    minutes_ahead: {...minutes, default: 60},
  }),
  get_destination_score: tool(
    'Стоит ли ехать в заданную зону? Прогноз спроса к прибытию.',
    {
      zone_id: zoneId,
      arrival_in_minutes: {...minutes, default: 0},
    },
    ['zone_id'],
  ),
  get_destination_demand_forecast: tool(
    'Будут ли заказы в заданной зоне к моменту прибытия?',
    {
      zone_id: zoneId,
      arrival_in_minutes: minutes,
    },
    ['zone_id', 'arrival_in_minutes'],
  ),
  compare_areas: tool(
    'В какой из двух зон сейчас выше спрос?',
    {
      zone_a_id: zoneId,
      zone_b_id: zoneId,
    },
    ['zone_a_id', 'zone_b_id'],
  ),
};

export type ToolName = keyof typeof tools;
type OrderTool = keyof typeof orderTools;
type DemandTool = Exclude<
  ToolName,
  | OrderTool
  | ShiftTool
  | LocationTool
  | StatisticsTool
  | StrategyTool
  | ControlTool
>;

function isOrderTool(name: ToolName): name is OrderTool {
  return Object.hasOwn(orderTools, name);
}

export type ToolStatus =
  | 'ok'
  | 'invalid_arguments'
  | 'unknown_tool'
  | 'unknown_zone'
  | 'insufficient_data'
  | 'driver_busy'
  | 'forbidden'
  | 'order_ambiguous'
  | 'order_unavailable'
  | 'shift_required'
  | 'unauthorized';

/** Tool descriptions shared by the protocol and language matcher. */
export const llmToolCatalog = Object.entries(tools).map(
  ([name, definition]) => ({name, ...definition}),
);

/** Builds the WebSocket reply advertising available assistant tools. */
export function listLlmTools(): WireReply[] {
  return [
    {
      type: 'llm_tools',
      payload: {tools: llmToolCatalog},
    },
  ];
}

function toolResult(
  name: string | null,
  status: ToolStatus,
  data?: object,
  message?: string,
): WireReply[] {
  return [
    {
      type: 'llm_tool_result',
      payload: {
        name,
        status,
        data: data ?? null,
        message: message ?? formatLlmToolMessage(name, status, data),
      },
    },
  ];
}

function readArguments(name: ToolName, input: unknown) {
  const args = record(input);
  const {properties, required} = tools[name].parameters;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) {
      throw new InvalidInput(`Неизвестное поле ${key}`);
    }
  }
  for (const [key, schema] of Object.entries(properties)) {
    if (!Object.hasOwn(args, key) && !required.includes(key)) {
      continue;
    }
    if (schema.type === 'integer') {
      integer(args[key], key, schema.minimum, schema.maximum);
    } else if (
      typeof args[key] !== 'string' ||
      args[key].length < schema.minLength ||
      args[key].length > schema.maxLength
    ) {
      throw new InvalidInput(`Некорректное поле ${key}`);
    }
  }
  return args;
}

async function callDemandTool(
  name: DemandTool,
  args: Record<string, unknown>,
  ts: string,
): Promise<WireReply[]> {
  const now = Date.parse(ts.replace(' ', 'T') + 'Z');
  if (name === 'get_area_activity_history') {
    const date = String(
      args.date ?? new Date(now - dayMs).toISOString().slice(0, 10),
    );
    readCalendarDate(date);
    const result = await readAreaActivity(
      pool,
      now,
      Number(args.zone_id),
      date,
    );
    return result
      ? toolResult(name, result.status, result.data)
      : toolResult(name, 'insufficient_data');
  }

  const destination =
    name === 'get_destination_score' ||
    name === 'get_destination_demand_forecast';
  const offset =
    name === 'get_demand_forecast'
      ? Number(args.minutes_ahead ?? 60)
      : destination
        ? Number(args.arrival_in_minutes ?? 0)
        : 0;
  const target =
    Math.floor((now + offset * 60_000) / demandWindowMs) * demandWindowMs;
  let starts = [target];
  if (name === 'get_demand_trend') {
    starts = [target, target + demandWindowMs];
  }
  if (name === 'get_next_demand_peak') {
    starts = Array.from(
      {length: 48},
      (_, index) => target + (index + 1) * demandWindowMs,
    );
  }
  const zoneIds =
    name === 'compare_areas'
      ? [Number(args.zone_a_id), Number(args.zone_b_id)]
      : name === 'get_area_demand' || destination
        ? [Number(args.zone_id)]
        : undefined;
  if (name === 'compare_areas' && zoneIds![0] === zoneIds![1]) {
    throw new InvalidInput('Для сравнения нужны две разные зоны');
  }

  const nearby =
    name === 'get_nearby_hotspots'
      ? {
          zoneId: Number(args.zone_id),
          radiusKm: Number(args.radius_km ?? 5),
        }
      : undefined;
  const history = await readAssistantDemand(pool, now, starts, {
    zoneIds,
    nearby,
    destinations: name === 'get_popular_destinations',
  });
  if (!history) {
    return toolResult(name, 'insufficient_data');
  }
  const metadata = {
    source: history.source,
    history_cutoff: history.history_cutoff,
  };
  if (name === 'get_next_demand_peak') {
    const best = history.windows
      .filter((window) => window.city_expected_orders !== null)
      .sort((a, b) => b.city_expected_orders! - a.city_expected_orders!)[0];
    if (!best) {
      return toolResult(name, 'insufficient_data', metadata);
    }
    const {
      starts_at,
      ends_at,
      observation_days,
      city_expected_orders,
      confidence,
    } = best;
    return toolResult(name, 'ok', {
      ...metadata,
      starts_at,
      ends_at,
      observation_days,
      city_expected_orders,
      confidence,
    });
  }
  if (name === 'get_demand_trend') {
    const windows = history.windows.map(
      ({zones: _zones, destinations: _destinations, ...window}) => window,
    );
    const [current, next] = windows;
    const before = current!.city_expected_orders;
    const after = next!.city_expected_orders;
    if (before === null || after === null) {
      return toolResult(name, 'insufficient_data', {...metadata, windows});
    }
    const trend =
      after > before ? 'rising' : after < before ? 'falling' : 'stable';
    return toolResult(name, 'ok', {
      ...metadata,
      trend,
      change_in_expected_orders: after - before,
      windows,
    });
  }

  const window = history.windows[0]!;
  const {starts_at, ends_at, observation_days, zones} = window;
  const data = {...metadata, starts_at, ends_at, observation_days};
  if (name === 'get_popular_destinations') {
    return toolResult(
      name,
      window.destinations.length ? 'ok' : 'insufficient_data',
      {
        ...data,
        destinations: window.destinations,
      },
    );
  }
  const publicZones = zones.map(({known: _known, ...zone}) => zone);
  if (nearby) {
    const location = {
      ...data,
      zone_id: nearby.zoneId,
      radius_km: nearby.radiusKm,
    };
    if (!history.originKnown) {
      return toolResult(name, 'unknown_zone', location);
    }
    const ranked = publicZones
      .filter((zone) => zone.level === 'HIGH' || zone.level === 'VERY_HIGH')
      .map((zone) => ({
        ...zone,
        distance_km: history.nearbyDistances.get(zone.zone_id)!,
      }))
      .sort(
        (a, b) =>
          b.score! - a.score! ||
          a.distance_km - b.distance_km ||
          a.zone_id - b.zone_id,
      )
      .slice(0, 5);
    return toolResult(
      name,
      window.city_expected_orders === null ? 'insufficient_data' : 'ok',
      {...location, zones: ranked},
    );
  }
  if (name === 'get_low_demand_zones') {
    const ranked = publicZones
      .filter((zone) => zone.level === 'LOW' || zone.level === 'VERY_LOW')
      .sort((a, b) => a.score! - b.score! || a.zone_id - b.zone_id)
      .slice(0, 5);
    return toolResult(
      name,
      window.city_expected_orders === null ? 'insufficient_data' : 'ok',
      {...data, zones: ranked},
    );
  }
  if (zoneIds) {
    const unknown = zones
      .filter((zone) => !zone.known)
      .map((zone) => zone.zone_id);
    if (unknown.length) {
      return toolResult(name, 'unknown_zone', {
        ...data,
        unknown_zone_ids: unknown,
        zones: publicZones,
      });
    }
    if (name === 'compare_areas') {
      const [a, b] = publicZones;
      const [left, right] = [a!.score, b!.score];
      const comparable = left !== null && right !== null;
      return toolResult(name, comparable ? 'ok' : 'insufficient_data', {
        ...data,
        zones: publicZones,
        tie: comparable && left === right,
        winner_zone_id:
          !comparable || left === right
            ? null
            : left > right
              ? a!.zone_id
              : b!.zone_id,
      });
    }
    return toolResult(
      name,
      publicZones[0]!.score === null ? 'insufficient_data' : 'ok',
      {
        ...data,
        zone: publicZones[0],
      },
    );
  }
  const ranked = publicZones
    .filter((zone) => zone.score !== null)
    .sort((a, b) => b.score! - a.score! || a.zone_id - b.zone_id)
    .slice(0, 5);
  return toolResult(name, ranked.length ? 'ok' : 'insufficient_data', {
    ...data,
    zones: ranked,
  });
}

async function callStatisticsTool(
  name: StatisticsTool,
  driverId: string,
  args: Record<string, unknown>,
) {
  const timeZone = String(args.time_zone);
  if (name === 'get_shift_summary') {
    const summary = await readShiftSummary(driverId, timeZone);
    return summary
      ? toolResult(name, 'ok', summary)
      : toolResult(name, 'insufficient_data');
  }
  if (name === 'get_income_per_hour' || name === 'compare_driver_performance') {
    const [today, yesterday] = await readDriverPerformance(driverId, timeZone);
    if (!today || !yesterday) {
      return toolResult(name, 'insufficient_data');
    }
    if (name === 'get_income_per_hour') {
      return toolResult(
        name,
        today.gross_income_per_hour_rub === null ? 'insufficient_data' : 'ok',
        today,
      );
    }
    const difference = today.gross_earnings_rub - yesterday.gross_earnings_rub;
    const hourlyChange =
      today.gross_income_per_hour_rub === null ||
      yesterday.gross_income_per_hour_rub === null
        ? null
        : roundMoney(
            today.gross_income_per_hour_rub -
              yesterday.gross_income_per_hour_rub,
          );
    return toolResult(name, 'ok', {
      today,
      yesterday,
      comparison_basis: 'gross_earnings',
      gross_earnings_change_rub: difference,
      completed_orders_change:
        today.completed_orders - yesterday.completed_orders,
      gross_income_per_hour_change_rub: hourlyChange,
      result: difference > 0 ? 'higher' : difference < 0 ? 'lower' : 'equal',
    });
  }
  const stats = await readDriverStatistics(driverId, timeZone);
  if (name === 'get_daily_goal_progress') {
    const goal = Number(args.goal_rub);
    const gross = stats.gross_earnings_rub;
    return toolResult(name, 'ok', {
      ...stats,
      goal_rub: goal,
      remaining_rub: Math.max(0, goal - gross),
      progress_percent: roundMoney((gross / goal) * 100),
      goal_reached: gross >= goal,
    });
  }
  if (name !== 'get_average_order_price') {
    return toolResult(name, 'ok', stats);
  }
  const {gross_earnings_rub, ...day} = stats;
  return toolResult(name, 'ok', {
    ...day,
    average_order_price_rub: day.completed_orders
      ? roundMoney(gross_earnings_rub / day.completed_orders)
      : null,
  });
}

/** Validates and dispatches a tool call from the Drivee protocol. */
export async function callLlmTool(
  context: AssistantContext,
  actor: Actor | undefined,
  payload: Record<string, unknown>,
  ts: string,
): Promise<WireReply[]> {
  const name =
    typeof payload.name === 'string' && payload.name.length <= 64
      ? payload.name
      : null;
  if (name === null) {
    return toolResult(null, 'invalid_arguments');
  }
  if (!Object.hasOwn(tools, name)) {
    return toolResult(name, 'unknown_tool');
  }
  const toolName = name as ToolName;
  try {
    const args = readArguments(toolName, payload.arguments);
    if (isControlTool(toolName)) {
      const now = Date.parse(ts.replace(' ', 'T') + 'Z');
      const control = await callControlTool(
        pool,
        context,
        actor,
        toolName,
        args,
        now,
      );
      const replies = toolResult(
        name,
        control.status,
        control.data,
        control.message,
      );
      if (control.event) {
        replies.push(control.event);
      }
      return replies;
    }
    if (isStrategyTool(toolName)) {
      if (!context.active) {
        return toolResult(name, 'shift_required');
      }
      if (!context.economics) {
        return toolResult(name, 'insufficient_data');
      }
      const now = Date.parse(ts.replace(' ', 'T') + 'Z');
      const grouping =
        toolName === 'get_optimal_pickup_distance'
          ? 'pickup'
          : toolName === 'get_optimal_trip_distance'
            ? 'trip'
            : 'order_type';
      const evidence = await readOrderStrategy(
        pool,
        now,
        context.economics,
        grouping,
      );
      if (!evidence) {
        return toolResult(name, 'insufficient_data');
      }
      return toolResult(
        name,
        evidence.groups.length ? 'ok' : 'insufficient_data',
        {
          ...evidence,
          recommended_group: evidence.groups[0] ?? null,
        },
      );
    }
    if (isStatisticsTool(toolName)) {
      if (actor?.role !== 'driver') {
        return toolResult(name, 'unauthorized');
      }
      return await callStatisticsTool(toolName, actor.id, args);
    }
    if (isLocationTool(toolName)) {
      const now = Date.parse(ts.replace(' ', 'T') + 'Z');
      const result = await callLocationTool(pool, context, toolName, args, now);
      return toolResult(name, result.status, result.data);
    }
    if (isShiftTool(toolName)) {
      const now = Date.parse(ts.replace(' ', 'T') + 'Z');
      const result = await planShiftTool(pool, toolName, args, now);
      return result
        ? toolResult(name, result.status, result.data)
        : toolResult(name, 'insufficient_data');
    }
    if (!isOrderTool(toolName)) {
      return await callDemandTool(toolName, args, ts);
    }
    if (!context.active) {
      return toolResult(name, 'shift_required');
    }
    const {order, ambiguous} = context.resolveOrder(
      ts,
      args.order_id as number | undefined,
    );
    if (!order) {
      return ambiguous
        ? toolResult(
            name,
            'order_ambiguous',
            undefined,
            'Уточните номер заказа',
          )
        : toolResult(name, 'order_unavailable');
    }
    const orderData = {order_id: order.order_id};
    if (toolName === 'get_price_per_km') {
      const tripKm = (order.trip_distance_m ?? 0) / 1000;
      const price = order.passenger_price;
      if (price === null || price <= 0 || tripKm <= 0) {
        return toolResult(name, 'insufficient_data', orderData);
      }
      return toolResult(name, 'ok', {
        ...orderData,
        passenger_price_rub: price,
        trip_distance_km: tripKm,
        price_per_km_rub: roundMoney(price / tripKm),
      });
    }
    if (toolName === 'get_pickup_cost') {
      const pickupKm = order.pickup_m / 1000;
      const rate = context.economics?.costPerKm ?? null;
      if (pickupKm > 0 && rate === null) {
        return toolResult(name, 'insufficient_data', orderData);
      }
      return toolResult(name, 'ok', {
        ...orderData,
        pickup_distance_km: pickupKm,
        cost_per_km_rub: rate,
        pickup_cost_rub: roundMoney(pickupKm * (rate ?? 0)),
      });
    }
    if (
      toolName === 'get_minimum_price' ||
      toolName === 'calculate_trip_profit' ||
      toolName === 'calculate_hourly_income'
    ) {
      if (!context.economics) {
        return toolResult(name, 'insufficient_data', orderData);
      }
      const pricingOrder = toPricingOrder(order, ts, context.economics);
      const economics = calculateEconomics(pricingOrder);
      const metric =
        toolName === 'get_minimum_price'
          ? 'minimum_target_price_rub'
          : toolName === 'calculate_trip_profit'
            ? 'net_income_rub'
            : 'net_hourly_income_rub';
      const value =
        toolName === 'get_minimum_price'
          ? economics.minimumTargetPrice
          : toolName === 'calculate_trip_profit'
            ? economics.netIncome
            : economics.netHourlyIncome;
      return toolResult(name, value === null ? 'insufficient_data' : 'ok', {
        ...orderData,
        [metric]:
          value === null
            ? null
            : toolName === 'get_minimum_price'
              ? Math.ceil(value)
              : roundMoney(value),
      });
    }
    const marketOnly =
      toolName !== 'get_recommended_price' &&
      toolName !== 'evaluate_order' &&
      toolName !== 'get_price_strategy';
    if (marketOnly && !order.trip_distance_m) {
      return toolResult(name, 'insufficient_data', orderData);
    }
    const result = await (
      marketOnly
        ? priceAssistantOrder(order, ts, null)
        : recommendAssistantOrder(order, context, ts)
    ).catch((error) => {
      if (error instanceof InvalidPricingInput) {
        return null;
      }
      throw error;
    });
    if (!result) {
      return toolResult(name, 'insufficient_data', orderData);
    }
    const data = {...orderData, history_cutoff: result.historyCutoff};
    if (marketOnly) {
      const {marketConfidence, matchedTrips, percentiles} = result.analytics;
      const sample = {
        ...data,
        confidence: marketConfidence,
        matched_trips: matchedTrips,
      };
      if (!percentiles) {
        return toolResult(name, 'insufficient_data', sample);
      }
      const [, p25, median, p75] = percentiles;
      if (toolName === 'get_market_price') {
        return toolResult(name, 'ok', {...sample, market_price_rub: median});
      }
      const range = {...sample, p25_rub: p25, median_rub: median, p75_rub: p75};
      if (toolName === 'get_price_range') {
        return toolResult(name, 'ok', range);
      }
      const price = Number(args.price_rub);
      const position =
        price < p25
          ? 'below_market'
          : price > p75
            ? 'above_market'
            : 'within_market';
      return toolResult(name, 'ok', {...range, price_rub: price, position});
    }
    if (toolName === 'get_price_strategy') {
      const price =
        args.price_rub === undefined
          ? result.pricing.passengerPrice
          : Number(args.price_rub);
      const minimum = result.economics.minimumTargetPrice;
      const {percentiles, marketConfidence, matchedTrips} = result.analytics;
      const sample = {
        ...data,
        price_rub: price,
        minimum_target_price_rub: minimum === null ? null : Math.ceil(minimum),
        confidence: marketConfidence,
        matched_trips: matchedTrips,
      };
      if (price === null || !percentiles || minimum === null) {
        return toolResult(name, 'insufficient_data', sample);
      }
      const [, p25, median, p75] = percentiles;
      const floor = Math.ceil(minimum);
      const acceptable = Math.max(floor, Math.ceil(p25));
      const suggested =
        price < acceptable
          ? acceptable
          : price > p75 && floor <= p75
            ? Math.min(price, Math.max(floor, Math.ceil(median)))
            : price;
      const recommendation =
        floor > 2147483647
          ? 'target_unreachable'
          : suggested > price
            ? 'raise'
            : suggested < price
              ? 'lower'
              : floor > p75
                ? 'market_below_target'
                : 'hold';
      return toolResult(name, 'ok', {
        ...sample,
        p25_rub: p25,
        median_rub: median,
        p75_rub: p75,
        recommendation,
        suggested_price_rub: suggested <= 2147483647 ? suggested : null,
      });
    }
    if (toolName === 'get_recommended_price') {
      const price = result.pricing.recommendedPrice;
      const available = price !== null && price > 0 && price <= 2147483647;
      return toolResult(name, available ? 'ok' : 'insufficient_data', {
        ...data,
        recommended_price_rub: available ? price : null,
        confidence: result.analytics.confidence,
        minimum_target_price_rub: result.economics.minimumTargetPrice,
      });
    }
    return toolResult(
      name,
      result.status === 'UNKNOWN' ? 'insufficient_data' : 'ok',
      {
        ...data,
        verdict: result.status,
        confidence: result.economics.confidence,
        passenger_price_rub: result.pricing.passengerPrice,
        net_income_rub: result.economics.netIncome,
        net_hourly_income_rub: result.economics.netHourlyIncome,
        break_even_price_rub: result.economics.breakEvenPrice,
      },
    );
  } catch (error) {
    if (error instanceof InvalidPricingInput) {
      return toolResult(name, 'insufficient_data');
    }
    if (error instanceof InvalidInput) {
      return toolResult(name, 'invalid_arguments', undefined, error.message);
    }
    throw error;
  }
}
