import type {
  AnalyticsStats,
  OrderTiming,
  TimingEstimate,
  ZoneDemand,
  ZoneDistance,
} from '../analytics/types.js';
import {layoutZones} from './zone-layout.js';

const panel = document.querySelector<HTMLElement>('#analytics')!;
const day = document.querySelector<HTMLSelectElement>('#analytics-day')!;
const time = document.querySelector<HTMLSelectElement>('#analytics-time')!;
const destination = document.querySelector<HTMLSelectElement>(
  '#analytics-destination',
)!;
const viewport = document.querySelector<HTMLElement>('#analytics-viewport')!;
const map = document.querySelector<HTMLElement>('#analytics-map')!;
const mapStatus = document.querySelector<HTMLElement>('#analytics-map-status')!;
const retry = document.querySelector<HTMLButtonElement>('#analytics-retry')!;
const popup = document.querySelector<HTMLElement>('#analytics-popup')!;
const closeButton = document.querySelector<HTMLButtonElement>(
  '#analytics-popup-close',
)!;
const period = document.querySelector<HTMLElement>('#analytics-popup-period')!;
const timingStats = document.querySelector<HTMLElement>('#analytics-timing')!;
const zoneStats = document.querySelector<HTMLElement>('#analytics-zone-stats')!;
const routeTitle = document.querySelector<HTMLElement>(
  '#analytics-route-title',
)!;
const routeStats = document.querySelector<HTMLElement>(
  '#analytics-route-stats',
)!;
const decimal = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 2});
const money = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'RUB',
  maximumFractionDigits: 0,
});

let token: string | undefined;
let loaded = false;
let mapRequest: AbortController | undefined;
let statsRequest: AbortController | undefined;
let source = '';
let target = '';
let hoverPreview = false;
let restoringFocus = false;
const zoneButtons = new Map<string, HTMLButtonElement>();

for (let slot = 0; slot < 96; slot++) {
  const hh = String(Math.floor(slot / 4)).padStart(2, '0');
  const mm = String((slot % 4) * 15).padStart(2, '0');
  const label = `${hh}:${mm}`;
  time.add(new Option(label, label));
}
time.value = '12:00';

function empty(container: HTMLElement, text: string) {
  const message = document.createElement('p');
  message.className = 'label';
  message.textContent = text;
  container.replaceChildren(message);
}

function metrics(container: HTMLElement, values: [string, string][]) {
  const list = document.createElement('dl');
  list.className = 'analytics-metrics';
  for (const [label, value] of values) {
    const term = document.createElement('dt');
    const detail = document.createElement('dd');
    term.textContent = label;
    detail.textContent = value;
    list.append(term, detail);
  }
  container.replaceChildren(list);
}

function format(value: number | null, formatter = decimal) {
  return value === null ? '—' : formatter.format(value);
}

function formatEstimate({minutes, samples, period}: TimingEstimate) {
  const scope = period === 'hour' ? 'выбранный час' : 'все часы';
  const value = minutes === null ? 'Мало данных' : `${format(minutes)} мин`;
  return `${value} · ${scope}, наблюдений ${format(samples)}`;
}

function renderTiming(timing: OrderTiming | null) {
  if (!timing) {
    empty(timingStats, 'Временные показатели ещё не загружены.');
    return;
  }
  const heading = document.createElement('h4');
  heading.textContent = 'Заказы по часам';
  const chart = document.createElement('ol');
  chart.className = 'analytics-hour-chart';
  chart.setAttribute('aria-label', 'Количество заказов по часам создания');
  chart.setAttribute('role', 'list');
  const selectedHour = Number(time.value.slice(0, 2));
  const peak = Math.max(1, ...timing.orders_by_hour);
  for (const [hour, count] of timing.orders_by_hour.entries()) {
    const item = document.createElement('li');
    const hourLabel = String(hour).padStart(2, '0');
    const summary = `${hourLabel}:00 — ${format(count)}`;
    item.title = summary;
    if (hour === selectedHour) {
      item.setAttribute('aria-current', 'true');
    }
    const bar = document.createElement('span');
    bar.className = 'analytics-hour-bar';
    bar.style.height = `${(count / peak) * 100}%`;
    bar.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'analytics-hour-label';
    label.textContent = summary;
    item.append(bar, label);
    chart.append(item);
  }
  const axis = document.createElement('div');
  axis.className = 'analytics-hour-axis';
  axis.setAttribute('aria-hidden', 'true');
  for (const hour of ['00:00', '06:00', '12:00', '18:00', '23:00']) {
    const label = document.createElement('span');
    label.textContent = hour;
    axis.append(label);
  }
  const details = document.createElement('div');
  const hourLabel = String(selectedHour).padStart(2, '0');
  const values: [string, string][] = [
    [
      `Заказы в ${hourLabel}:00–${hourLabel}:59`,
      format(timing.orders_by_hour[selectedHour] ?? 0),
    ],
  ];
  if (timing.pickup) {
    values.push([
      'Примерно от заказа до подачи',
      formatEstimate(timing.pickup),
    ]);
  }
  if (timing.trip) {
    values.push([
      'Примерная длительность поездки',
      formatEstimate(timing.trip),
    ]);
  }
  metrics(details, values);
  timingStats.replaceChildren(heading, chart, axis, details);
}

const DEMAND_LABELS = {
  VERY_LOW: 'Очень низкий',
  LOW: 'Низкий',
  NORMAL: 'Обычный',
  HIGH: 'Высокий',
  VERY_HIGH: 'Очень высокий',
  UNKNOWN: 'Мало данных',
};
const CONFIDENCE_LABELS = {
  HIGH: 'высокая',
  MEDIUM: 'средняя',
  LOW: 'низкая',
  INSUFFICIENT: 'недостаточная',
};

function clockTime(minutes: number) {
  const rounded = Math.floor(minutes);
  const dayOffset = Math.floor(rounded / 1440);
  const hour = String(Math.floor((rounded % 1440) / 60)).padStart(2, '0');
  const minute = String(rounded % 60).padStart(2, '0');
  return dayOffset
    ? `${hour}:${minute} (+${dayOffset} дн.)`
    : `${hour}:${minute}`;
}

function demandMetrics(demand: ZoneDemand): [string, string][] {
  const arrival = clockTime(demand.startMinute);
  const end = clockTime(demand.startMinute + demand.durationMinutes);
  return [
    ['Спрос', `${DEMAND_LABELS[demand.level]} · ${arrival}–${end}`],
    ['Среднее число заказов', format(demand.meanOrders)],
    ['Дни наблюдений', format(demand.observationDays)],
    ['Достоверность спроса', CONFIDENCE_LABELS[demand.confidence]],
  ];
}

function renderStats({
  route,
  timing,
  historyCutoff,
  originDemand,
  destinationDemand,
  marketExample,
}: AnalyticsStats) {
  renderTiming(timing);
  if (!target) {
    if (originDemand) {
      metrics(zoneStats, demandMetrics(originDemand));
    } else {
      empty(zoneStats, 'История спроса ещё не загружена.');
    }
    return;
  }
  if (!marketExample) {
    empty(routeStats, 'История для рыночного ориентира ещё не загружена.');
    return;
  }
  const values: [string, string][] = [];
  if (marketExample.status === 'INSUFFICIENT_ROUTE') {
    values.push([
      'Типовая поездка',
      `Мало данных по маршруту · поездок ${format(marketExample.samples)}`,
    ]);
  } else {
    const scope =
      marketExample.period === 'hour'
        ? 'выбранный час'
        : 'все часы выбранного типа дня';
    values.push(
      [
        'Типовая поездка',
        `${format(marketExample.routeDistanceKm)} км · ${format(marketExample.routeDurationMinutes)} мин`,
      ],
      [
        'Длина подачи',
        marketExample.pickupDistanceKm === null
          ? 'Мало данных'
          : `${format(marketExample.pickupDistanceKm)} км`,
      ],
      [
        'Длительность подачи',
        marketExample.pickupDurationMinutes === null
          ? 'Мало данных'
          : `${format(marketExample.pickupDurationMinutes)} мин`,
      ],
      [
        'Выборка маршрута',
        `${scope} · поездок ${format(marketExample.samples)}`,
      ],
      [
        'Рыночный ориентир KNN',
        marketExample.median === null
          ? 'Мало аналогов'
          : format(marketExample.median, money),
      ],
      ['Аналоги KNN', format(marketExample.matchedTrips)],
    );
    if (marketExample.median !== null) {
      values.push(
        [
          'Диапазон P25–P75',
          `${format(marketExample.p25, money)} – ${format(marketExample.p75, money)}`,
        ],
        ['Достоверность KNN', CONFIDENCE_LABELS[marketExample.confidence]],
      );
    }
  }
  if (route?.median_final_price != null) {
    values.push([
      'Историческая медиана за выбранный час',
      format(route.median_final_price, money),
    ]);
  }
  if (historyCutoff) {
    values.push([
      'Данные до',
      historyCutoff.slice(0, 10).split('-').reverse().join('.'),
    ]);
  }
  if (destinationDemand) {
    const details = demandMetrics(destinationDemand);
    details[0]![0] = 'Спрос к прибытию';
    values.push(...details);
  } else {
    values.push([
      'Спрос к прибытию',
      'Мало данных для оценки времени прибытия',
    ]);
  }
  metrics(routeStats, values);
}

async function request<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    signal,
    headers: {Authorization: `Bearer ${token}`},
  });
  if (response.status === 503) {
    throw new Error('Данные аналитики ещё не опубликованы.');
  }
  if (!response.ok) {
    throw new Error('Не удалось получить данные аналитики.');
  }
  return response.json() as Promise<T>;
}

function positionPopup() {
  if (popup.hidden || panel.hidden) {
    return;
  }
  const button = zoneButtons.get(target || source);
  if (!button) {
    return;
  }
  const anchor = button.getBoundingClientRect();
  const mapBounds = viewport.getBoundingClientRect();
  const width = popup.offsetWidth;
  const height = popup.offsetHeight;
  const screenWidth = document.documentElement.clientWidth;
  const screenHeight = document.documentElement.clientHeight;
  const inset = 12;
  const gap = 6;
  const right = Math.min(anchor.right, mapBounds.right);
  const left = Math.max(anchor.left, mapBounds.left);
  const below = Math.min(anchor.bottom, mapBounds.bottom) + gap;
  const above = Math.max(anchor.top, mapBounds.top) - height - gap;
  let x = right + gap;
  let y = anchor.top;
  if (screenWidth <= 520) {
    x = inset;
    y = below + height <= screenHeight - inset ? below : above;
  } else if (x + width > screenWidth - inset) {
    x = left - width - gap;
  }
  popup.style.left = `${Math.max(inset, Math.min(x, screenWidth - width - inset))}px`;
  popup.style.top = `${Math.max(inset, Math.min(y, screenHeight - height - inset))}px`;
}

async function loadStats() {
  statsRequest?.abort();
  if (panel.hidden || popup.hidden || token === undefined || !source) {
    return;
  }
  routeTitle.textContent = target
    ? `${source} → ${target}`
    : `Спрос · зона ${source}`;
  period.textContent = `${day.selectedOptions[0]?.textContent} · ${time.value}`;
  zoneStats.hidden = Boolean(target);
  routeStats.hidden = !target;
  const content = target ? routeStats : zoneStats;
  const query = new URLSearchParams({
    dayType: day.value,
    time: time.value,
    from: source,
  });
  if (target) {
    query.set('to', target);
  }
  timingStats.replaceChildren();
  empty(
    content,
    target ? 'Загружаем статистику маршрута…' : 'Загружаем показатели зоны…',
  );
  positionPopup();
  const controller = new AbortController();
  statsRequest = controller;
  try {
    const stats = await request<AnalyticsStats>(
      `/api/analytics/stats?${query}`,
      controller.signal,
    );
    if (!controller.signal.aborted) {
      renderStats(stats);
      positionPopup();
    }
  } catch (error) {
    if (controller.signal.aborted) {
      return;
    }
    const message =
      error instanceof Error ? error.message : 'Не удалось загрузить данные.';
    empty(content, message);
    positionPopup();
  }
}

function setTarget(zone: string) {
  zoneButtons.get(target)?.classList.remove('analytics-destination');
  target = zone;
  destination.value = target;
  zoneButtons.get(target)?.classList.add('analytics-destination');
}

function preview(zone: string, centerZone = false, fromHover = false) {
  if (!source) {
    return;
  }
  if (!zone || zone === source) {
    closePopup();
    return;
  }
  if (!popup.hidden && target === zone) {
    if (!fromHover) {
      hoverPreview = false;
    }
    return;
  }
  setTarget(zone);
  hoverPreview = fromHover;
  popup.hidden = false;
  if (centerZone) {
    const button = zoneButtons.get(zone);
    if (button) {
      center(button);
    }
  }
  void loadStats();
}

function closePopup() {
  const anchor = popup.contains(document.activeElement)
    ? zoneButtons.get(target || source)
    : undefined;
  statsRequest?.abort();
  hoverPreview = false;
  popup.hidden = true;
  setTarget('');
  if (anchor) {
    restoringFocus = true;
    anchor.focus({preventScroll: true});
    restoringFocus = false;
  }
}

function center(button: HTMLButtonElement) {
  viewport.scrollTo({
    left: map.offsetLeft + button.offsetLeft - viewport.clientWidth / 2,
    top: map.offsetTop + button.offsetTop - viewport.clientHeight / 2,
  });
}

function selectSource(zone: string, button: HTMLButtonElement) {
  zoneButtons.get(source)?.setAttribute('aria-pressed', 'false');
  closePopup();
  source = zone;
  button.setAttribute('aria-pressed', 'true');
  destination.disabled = zoneButtons.size < 2;
  for (const option of destination.options) {
    option.disabled = option.value === source;
  }
  center(button);
}

function renderMap(points: ReturnType<typeof layoutZones>) {
  zoneButtons.clear();
  map.replaceChildren();
  destination.replaceChildren(new Option('Выберите зону', ''));
  let width = 0;
  let height = 0;
  for (const {zone, x, y} of points) {
    width = Math.max(width, x + 42);
    height = Math.max(height, y + 37);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'analytics-hex';
    button.style.left = `${x}px`;
    button.style.top = `${y}px`;
    button.title = zone;
    button.setAttribute('aria-label', `Зона ${zone}`);
    button.setAttribute('aria-pressed', 'false');
    const label = document.createElement('span');
    label.textContent = zone;
    button.append(label);
    button.addEventListener('click', () => selectSource(zone, button));
    button.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'touch') {
        preview(zone, false, true);
      }
    });
    button.addEventListener('pointerleave', (event) => {
      if (event.pointerType !== 'touch' && hoverPreview && target === zone) {
        closePopup();
      }
    });
    button.addEventListener('focus', () => {
      if (
        !restoringFocus &&
        button.matches(':focus-visible') &&
        zone !== source
      ) {
        preview(zone);
      }
    });
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' || !source) {
        return;
      }
      event.preventDefault();
      preview(zone);
      closeButton.focus({preventScroll: true});
    });
    zoneButtons.set(zone, button);
    map.append(button);
  }
  for (const zone of [...zoneButtons.keys()].sort()) {
    destination.add(new Option(zone, zone));
  }
  map.style.width = `${width}px`;
  map.style.height = `${height}px`;
  viewport.scrollTo({left: map.offsetLeft, top: map.offsetTop});
}

async function loadMap() {
  mapRequest?.abort();
  const controller = new AbortController();
  mapRequest = controller;
  mapStatus.hidden = false;
  mapStatus.textContent = 'Загружаем карту зон…';
  retry.hidden = true;
  try {
    const {distances} = await request<{distances: ZoneDistance[]}>(
      '/api/analytics/zones',
      controller.signal,
    );
    if (controller.signal.aborted) {
      return;
    }
    renderMap(layoutZones(distances));
    loaded = true;
    mapStatus.hidden = distances.length > 0;
    mapStatus.textContent = 'В опубликованной таблице расстояний пока нет зон.';
  } catch (error) {
    if (controller.signal.aborted) {
      return;
    }
    mapStatus.textContent =
      error instanceof Error ? error.message : 'Не удалось загрузить карту.';
    retry.hidden = false;
  }
}

day.addEventListener('change', () => void loadStats());
time.addEventListener('change', () => void loadStats());
destination.addEventListener('change', () => preview(destination.value, true));
closeButton.addEventListener('click', closePopup);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !panel.hidden && !popup.hidden) {
    event.preventDefault();
    closePopup();
  }
});
viewport.addEventListener('scroll', positionPopup, {passive: true});
window.addEventListener('scroll', positionPopup, {passive: true});
window.addEventListener('resize', positionPopup);
retry.addEventListener('click', () => void loadMap());

/** Controls the analytics panel and supplies its authentication token. */
export function setAnalyticsVisible(visible: boolean, currentToken?: string) {
  panel.hidden = !visible;
  if (!visible) {
    mapRequest?.abort();
    closePopup();
    if (!currentToken) {
      token = undefined;
      loaded = false;
      source = '';
      target = '';
      destination.disabled = true;
      day.value = 'weekday';
      time.value = '12:00';
      zoneButtons.clear();
      map.replaceChildren();
      zoneStats.replaceChildren();
      routeStats.replaceChildren();
    }
    return;
  }
  token = currentToken;
  if (!loaded) {
    void loadMap();
  } else {
    const selected = zoneButtons.get(source);
    if (selected) {
      center(selected);
    }
  }
  void loadStats();
}
