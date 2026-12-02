import {
  demandWindowMs,
  readAreaActivity,
  readAssistantDemand,
} from '../../analytics/assistant-demand.js';
import {dayMs} from '../../pricing/model.js';
import {pool} from '../../server/database.js';
import type {WireReply} from '../context.js';
import {InvalidInput, parseTs} from '../input.js';
import {readCalendarDate} from '../shift-planning.js';
import {minutes, tool, zoneId} from './schema.js';
import {toolResult} from './result.js';

export const demandTools = {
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

/** Demand and forecast tools answered from the historical demand model. */
export type DemandTool = keyof typeof demandTools;

export async function callDemandTool(
  name: DemandTool,
  args: Record<string, unknown>,
  ts: string,
): Promise<WireReply[]> {
  const now = parseTs(ts);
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
