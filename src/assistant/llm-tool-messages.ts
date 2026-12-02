import type {ToolName, ToolStatus} from './llm-tools.js';

type Data = Record<string, unknown>;

const number = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 2});

function object(value: unknown): Data {
  return value !== null && typeof value === 'object' ? value as Data : {};
}

function objects(value: unknown): Data[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function amount(value: unknown, unit: string): string {
  return typeof value === 'number' ? `${number.format(value)} ${unit}` : 'нет данных';
}

function money(value: unknown): string {
  return amount(value, '₽');
}

function metric(label: string, key: string, unit = '₽') {
  return (data: Data) => `${label} — ${amount(data[key], unit)}.`;
}

function choice(value: unknown, labels: Readonly<Record<string, string>>): string {
  return typeof value === 'string' && Object.hasOwn(labels, value)
    ? labels[value]!
    : 'Вывод по этим данным недоступен.';
}

function interval(data: Data): string {
  return [data.starts_at, data.ends_at]
    .map((value) => String(value).replace('T', ' ').slice(0, 16))
    .join(' – ');
}

function zones(label: string, empty: string, key = 'zones') {
  return (data: Data) => {
    const ids = objects(data[key]).slice(0, 5).map((zone) => zone.zone_id);
    return ids.length ? `${label} — ${ids.join(', ')}.` : empty;
  };
}

function zoneDemand(data: Data, label: string): string {
  const zone = object(data.zone);
  return `${label} в зоне ${zone.zone_id} — ${amount(zone.expected_orders, 'заказов')} (${interval(data)}).`;
}

function distanceBand(value: unknown): string {
  const {from_km, to_km_exclusive} = object(value);
  return to_km_exclusive === null
    ? `от ${amount(from_km, 'км')}`
    : `${number.format(Number(from_km))}–${amount(to_km_exclusive, 'км')}`;
}

function relocation(data: Data, label: string, empty: string): string {
  if (data.zone === null) {
    return empty;
  }
  const zone = object(data.zone);
  return `${label} — зона ${zone.zone_id}, примерно ${amount(zone.estimated_minutes, 'мин')} в пути.`;
}

const successMessages: Record<ToolName, (data: Data) => string> = {
  get_recommended_price: metric('Рекомендуемая цена', 'recommended_price_rub'),
  get_minimum_price: metric('Минимальная целевая цена', 'minimum_target_price_rub'),
  calculate_trip_profit: metric('Чистый доход за поездку', 'net_income_rub'),
  calculate_hourly_income: metric('Чистый доход с учётом подачи', 'net_hourly_income_rub', '₽/ч'),
  evaluate_order: (data) => {
    const verdict = choice(data.verdict, {
      UNPROFITABLE: 'Заказ убыточен.',
      LOW_PROFIT: 'Доходность заказа ниже целевой.',
      ACCEPTABLE: 'У заказа приемлемая доходность.',
      PROFITABLE: 'Заказ выгоден.',
      VERY_PROFITABLE: 'Заказ очень выгоден.',
    });
    return typeof data.net_income_rub === 'number'
      ? `${verdict} Чистый доход — ${money(data.net_income_rub)}.`
      : verdict;
  },
  get_market_price: metric('Медианная цена похожих поездок', 'market_price_rub'),
  get_price_range: (data) =>
    `Средние 50% цен похожих поездок — от ${money(data.p25_rub)} до ${money(data.p75_rub)}.`,
  get_price_per_km: metric('Цена за километр поездки без подачи', 'price_per_km_rub', '₽/км'),
  get_pickup_cost: metric('Стоимость подачи', 'pickup_cost_rub'),
  get_price_strategy: (data) => choice(data.recommendation, {
    raise: `Повысьте цену до ${money(data.suggested_price_rub)}.`,
    lower: `Снизьте цену до ${money(data.suggested_price_rub)}.`,
    hold: `Оставьте цену ${money(data.suggested_price_rub)}.`,
    market_below_target: `Целевая цена ${money(data.minimum_target_price_rub)} выше рыночного диапазона.`,
    target_unreachable: 'Целевая цена превышает допустимую сумму заказа.',
  }),
  get_price_competitiveness: (data) => {
    const position = choice(data.position, {
      below_market: 'ниже рыночного диапазона',
      above_market: 'выше рыночного диапазона',
      within_market: 'в рыночном диапазоне',
    });
    return `Цена ${money(data.price_rub)} ${position} (${money(data.p25_rub)} – ${money(data.p75_rub)}).`;
  },
  get_driver_statistics: (data) =>
    `Сегодня в Buddee завершено заказов — ${number.format(Number(data.completed_orders))}. Выручка — ${money(data.gross_earnings_rub)}.`,
  get_today_income: metric('Выручка в Buddee за сегодня', 'gross_earnings_rub'),
  get_average_order_price: (data) => data.average_order_price_rub === null
    ? 'Сегодня в Buddee ещё нет завершённых заказов для расчёта средней цены.'
    : `Средняя цена завершённого заказа — ${money(data.average_order_price_rub)}.`,
  get_income_per_hour: metric('Выручка за час зарегистрированной смены', 'gross_income_per_hour_rub', '₽/ч'),
  get_daily_goal_progress: (data) => data.goal_reached === true
    ? `Дневная цель достигнута. Выручка — ${money(data.gross_earnings_rub)}.`
    : `До дневной цели осталось ${money(data.remaining_rub)}.`,
  compare_driver_performance: (data) =>
    `Выручка сегодня — ${money(object(data.today).gross_earnings_rub)}, вчера — ${money(object(data.yesterday).gross_earnings_rub)}.`,
  get_shift_summary: (data) =>
    `${data.active === true ? 'Текущая смена' : 'Последняя завершённая смена'}. Заказов выполнено — ${number.format(Number(data.completed_orders))}, выручка — ${money(data.gross_earnings_rub)}.`,
  get_optimal_pickup_distance: (data) =>
    `По истории наиболее доходная дистанция подачи — ${distanceBand(object(data.recommended_group).pickup_distance)}.`,
  get_optimal_trip_distance: (data) =>
    `По истории наиболее доходная длина поездки — ${distanceBand(object(data.recommended_group).trip_distance)}.`,
  get_best_order_types: (data) => {
    const group = object(data.recommended_group);
    return `Наиболее доходный тип заказа по истории — подача ${distanceBand(group.pickup_distance)}, поездка ${distanceBand(group.trip_distance)}.`;
  },
  set_minimum_order_price: (data) =>
    `Установлена минимальная цена заказа — ${money(object(data.filters).min_price)}.`,
  set_max_pickup_distance: (data) =>
    `Установлена максимальная дистанция подачи — ${amount(object(data.filters).max_pickup_m, 'м')}.`,
  exclude_area: () => 'Зона исключена из фильтра заказов.',
  include_area: () => 'Зона возвращена в рекомендации.',
  reset_filters: () => 'Фильтры заказов сброшены.',
  get_filters: (data) => {
    const {min_price, max_pickup_m, excluded_zones} = object(data.filters);
    const zones = Array.isArray(excluded_zones) ? excluded_zones : [];
    return [
      `Минимальная цена — ${typeof min_price === 'number' ? money(min_price) : 'не задана'}`,
      `подача — ${typeof max_pickup_m === 'number' ? amount(max_pickup_m, 'м') : 'без ограничения'}`,
      `исключённые зоны — ${zones.length ? zones.join(', ') : 'нет'}.`,
    ].join('; ');
  },
  set_target_hourly_income: metric('Целевой доход', 'target_hourly_income_rub', '₽/ч'),
  show_demand_heatmap: () => 'На карте показан прогноз спроса по зонам.',
  show_profitable_zones: zones('На карте показаны зоны с высоким прогнозом спроса', 'Зон с высоким прогнозом спроса для отображения на карте нет.'),
  start_shift: () => 'Смена начата.',
  end_shift: () => 'Смена завершена.',
  get_best_demand_zones: zones('Зоны с самым высоким прогнозом спроса', 'В прогнозе нет подходящих зон.'),
  get_nearby_hotspots: zones('Ближайшие зоны с высоким спросом', 'В заданном радиусе нет зон с высоким прогнозом спроса.'),
  get_demand_trend: (data) => choice(data.trend, {
    rising: `В следующий получас спрос вырастет примерно на ${amount(data.change_in_expected_orders, 'заказов')}.`,
    falling: `В следующий получас спрос снизится примерно на ${amount(Math.abs(Number(data.change_in_expected_orders)), 'заказов')}.`,
    stable: 'Прогноз спроса на текущий и следующий получас одинаковый.',
  }),
  get_low_demand_zones: zones('Зоны с низким прогнозом спроса', 'Зон с низким прогнозом спроса нет.'),
  get_next_demand_peak: (data) =>
    `Следующий прогнозируемый пик спроса — ${interval(data)}, около ${amount(data.city_expected_orders, 'заказов')}.`,
  get_popular_destinations: zones('Зоны с наибольшим ожидаемым числом высадок', 'В прогнозе нет популярных зон высадки.', 'destinations'),
  get_area_activity_history: (data) =>
    `В зоне ${data.zone_id} за ${data.date} создано заказов — ${number.format(Number(object(data.totals).created))}.`,
  get_area_demand: (data) => zoneDemand(data, 'Ожидаемый спрос'),
  get_demand_forecast: (data) =>
    `Прогноз на ${interval(data)}. ${zones('Зоны с наибольшим спросом', 'Подходящих зон нет.')(data)}`,
  get_destination_score: (data) => zoneDemand(data, 'Ожидаемый спрос к прибытию'),
  get_destination_demand_forecast: (data) => zoneDemand(data, 'Ожидаемый спрос к прибытию'),
  compare_areas: (data) => data.tie === true
    ? 'Прогноз спроса в зонах одинаковый.'
    : `Выше спрос в зоне ${data.winner_zone_id}.`,
  get_shift_end_recommendation: (data) => choice(data.recommendation, {
    end_shift: 'По прогнозу спрос низкий. Можно завершить смену.',
    continue_shift: 'По прогнозу спрос высокий. Стоит продолжить смену.',
    neutral: 'Прогноз спроса близок к обычному. Явной рекомендации по завершению смены нет.',
  }),
  get_relocation_recommendation: (data) =>
    relocation(data, 'Рекомендуемое направление переезда', 'Поблизости нет зон, где прогноз спроса оправдывает переезд.'),
  evaluate_stay_vs_move: (data) => data.recommendation === 'move'
    ? `К моменту прибытия спрос в зоне ${data.zone_id} будет выше. По прогнозу стоит переехать.`
    : `По прогнозу спрос в зоне ${data.zone_id} не выше. Стоит остаться в текущей зоне.`,
  get_nearest_profitable_zone: (data) =>
    relocation(data, 'Ближайшая подходящая зона с высоким спросом', 'Поблизости нет подходящей зоны с высоким прогнозом спроса.'),
  calculate_relocation_cost: metric('Расходы на переезд', 'estimated_cost_rub'),
  get_optimal_waiting_location: (data) =>
    `По прогнозу лучше ${data.recommendation === 'stay' ? 'остаться' : 'подождать заказов'} в зоне ${data.recommended_zone_id}.`,
  get_zone_accessibility: (data) =>
    `До зоны ${data.to_zone_id} примерно ${amount(data.distance_km, 'км')} и ${amount(data.estimated_minutes, 'мин')} в пути.`,
  get_best_shift_time: (data) => `Лучший интервал для начала смены — ${interval(data)}.`,
  get_best_shift_start_area: (data) =>
    `Рекомендуемая зона для начала смены — ${object(data.zone).zone_id}.`,
  get_shift_plan: (data) => {
    const parts = [`Рекомендуемая смена — ${interval(object(data.shift))}.`];
    if (data.start_zone) {
      parts.push(`Зона старта — ${object(data.start_zone).zone_id}.`);
    }
    if (data.break) {
      parts.push(`Перерыв — ${interval(object(data.break))}.`);
    }
    return parts.join(' ');
  },
  get_best_break_time: (data) => `Рекомендуемый перерыв — ${interval(data)}.`,
  get_best_working_hours: (data) =>
    `Лучшие часы по прогнозу спроса — ${objects(data.hours).map(interval).join(', ')}.`,
  compare_shift_periods: (data) => choice(data.winner, {
    tie: 'В обоих интервалах ожидается одинаковое число заказов в час.',
    first: `Выше ожидаемый спрос в час в первом интервале (${interval(object(data.first))}).`,
    second: `Выше ожидаемый спрос в час во втором интервале (${interval(object(data.second))}).`,
  }),
  get_work_schedule: (data) =>
    `Рекомендуемые смены — ${objects(data.days).filter((day) => day.shift !== null).map((day) => interval(object(day.shift))).join(', ')}.`,
  get_best_working_days: (data) => {
    const days = objects(data.days).filter((day) => day.city_expected_orders !== null);
    return `Дни по убыванию ожидаемого спроса — ${days.map((day) => String(day.starts_at).slice(0, 10)).join(', ')}.`;
  },
};

const statusMessages: Record<Exclude<ToolStatus, 'ok'>, string> = {
  insufficient_data: 'Для ответа пока недостаточно данных.',
  invalid_arguments: 'Проверьте имя функции и её аргументы.',
  unknown_tool: 'Эта функция отсутствует в каталоге.',
  unknown_zone: 'Зона не найдена. Проверьте её номер.',
  order_unavailable: 'Этот заказ недоступен. Укажите номер доступного заказа.',
  order_ambiguous: 'Уточните номер заказа.',
  shift_required: 'Сначала начните смену или задайте контекст заказа.',
  unauthorized: 'Для этого запроса нужен авторизованный водитель.',
  forbidden: 'Для этого водителя действие недоступно.',
  driver_busy: 'Сначала завершите назначенный заказ.',
};

/** Describes the actual tool outcome in Russian. */
export function formatLlmToolMessage(
  name: string | null,
  status: ToolStatus,
  data: object | undefined,
): string {
  if (status !== 'ok') {
    return statusMessages[status];
  }
  // Only catalog tools can reach this branch.
  return successMessages[name as ToolName](object(data));
}
