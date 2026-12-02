import type {DashboardOrderFrame} from './orders.js';
import {money} from './format.js';

const card = document.querySelector<HTMLElement>('#order-analytics')!;
const content = document.querySelector<HTMLElement>(
  '#order-analytics-content',
)!;
const decimal = new Intl.NumberFormat('ru-RU', {maximumFractionDigits: 1});
const arrivalTime = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'UTC',
});
const demandLabels = {
  VERY_LOW: 'Очень низкий',
  LOW: 'Низкий',
  NORMAL: 'Обычный',
  HIGH: 'Высокий',
  VERY_HIGH: 'Очень высокий',
};
const confidence = {
  HIGH: 'Высокая',
  MEDIUM: 'Средняя',
  LOW: 'Низкая',
  INSUFFICIENT: 'Недостаточная',
};
const unavailable = {
  MISSING_ROUTE: 'Длина маршрута неизвестна.',
  AMBIGUOUS_REPLAY: 'В истории найдено несколько подходящих записей заказа.',
  SOURCE_UNAVAILABLE: 'История симулятора временно недоступна.',
  INSUFFICIENT_ANALOGS: 'В истории недостаточно похожих поездок.',
};

interface OrderAnalytics {
  passengerPrice: number;
  routeDistanceKm: number | null;
  routeDurationMinutes: number | null;
  market: {
    median: number | null;
    p25: number | null;
    p75: number | null;
    matchedTrips: number;
    confidence: keyof typeof confidence;
  } | null;
  recommendedPrice: number | null;
  destination: {
    demandLevel: keyof typeof demandLabels | 'UNKNOWN';
    meanOrders: number | null;
  } | null;
  arrivalDemandWindow: {
    startAt: string;
    endAt: string;
    estimatedPickupDurationMinutes: number;
  } | null;
  historyCutoff: string | null;
  status: keyof typeof unavailable | 'AVAILABLE';
}

type OpenMode = 'hover' | 'focus' | 'touch';

let token: string | undefined;
let current:
  | {
      id: string;
      button: HTMLButtonElement;
      request: AbortController;
      mode: OpenMode;
    }
  | undefined;
let updatingRows = false;

/** Updates the credential used to fetch an order’s analytics. */
export function setOrderAnalyticsToken(value: string | undefined) {
  if (value !== token) {
    hideOrderAnalytics();
  }
  token = value;
}

/** Closes the popover and cancels its pending analytics request. */
export function hideOrderAnalytics() {
  current?.request.abort();
  current = undefined;
  card.hidden = true;
}

function position() {
  if (!current || !current.button.isConnected) {
    return;
  }
  const anchor = current.button.getBoundingClientRect();
  if (anchor.bottom <= 0 || anchor.top >= innerHeight) {
    hideOrderAnalytics();
    return;
  }
  const gap = 8;
  const left = Math.max(
    gap,
    Math.min(
      anchor.right - card.offsetWidth,
      innerWidth - card.offsetWidth - gap,
    ),
  );
  const below = anchor.bottom + gap;
  const top =
    below + card.offsetHeight <= innerHeight - gap
      ? below
      : Math.max(gap, anchor.top - card.offsetHeight - gap);
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

function render(values: Array<[string, string]>, note: string) {
  const metrics = document.createElement('dl');
  metrics.className = 'analytics-metrics';
  for (const [label, text] of values) {
    const term = document.createElement('dt');
    const value = document.createElement('dd');
    term.textContent = label;
    value.textContent = text;
    metrics.append(term, value);
  }
  content.replaceChildren(metrics);
  if (note) {
    const text = document.createElement('p');
    text.className = 'label';
    text.textContent = note;
    content.append(text);
  }
  position();
}

function renderData(data: OrderAnalytics) {
  const values: Array<[string, string]> = [
    ['Цена пассажира', money.format(data.passengerPrice)],
  ];
  if (data.routeDistanceKm !== null) {
    values.push([
      'Длина поездки',
      `${decimal.format(data.routeDistanceKm)} км`,
    ]);
  }
  if (data.routeDurationMinutes !== null) {
    values.push([
      'Длительность поездки',
      `${decimal.format(data.routeDurationMinutes)} мин`,
    ]);
  }
  if (data.market) {
    if (data.market.median !== null) {
      values.push(
        ['Рыночный ориентир KNN', money.format(data.market.median)],
        [
          'Диапазон P25–P75',
          `${money.format(Number(data.market.p25))} – ${money.format(Number(data.market.p75))}`,
        ],
      );
    }
    values.push(
      ['Аналоги', decimal.format(data.market.matchedTrips)],
      ['Достоверность', confidence[data.market.confidence]],
    );
  }
  if (data.recommendedPrice !== null) {
    values.push(['Рекомендуемая ставка', money.format(data.recommendedPrice)]);
  }
  const arrivalWindow = data.arrivalDemandWindow;
  if (arrivalWindow && data.destination?.meanOrders != null) {
    values.push(
      [
        'Спрос к прибытию',
        data.destination.demandLevel === 'UNKNOWN'
          ? 'Недостаточно данных'
          : demandLabels[data.destination.demandLevel],
      ],
      ['Среднее число заказов', decimal.format(data.destination.meanOrders)],
      [
        'Окно спроса',
        arrivalTime.formatRange(
          new Date(arrivalWindow.startAt),
          new Date(arrivalWindow.endAt),
        ),
      ],
      [
        'Подача по исторической медиане',
        `${decimal.format(arrivalWindow.estimatedPickupDurationMinutes)} мин`,
      ],
    );
  } else {
    values.push(['Спрос к прибытию', 'Недостаточно данных']);
  }
  if (data.historyCutoff) {
    values.push([
      'История до',
      data.historyCutoff.slice(0, 10).split('-').reverse().join('.'),
    ]);
  }
  render(values, data.status === 'AVAILABLE' ? '' : unavailable[data.status]);
}

async function show(
  button: HTMLButtonElement,
  order: DashboardOrderFrame,
  mode: OpenMode,
) {
  if (token === undefined) {
    return;
  }
  if (current?.id === order.id) {
    if (mode !== 'hover') {
      current.mode = mode;
    }
    return;
  }
  hideOrderAnalytics();
  const request = new AbortController();
  current = {id: order.id, button, request, mode};
  card.hidden = false;
  const initial: Array<[string, string]> = [
    ['Цена пассажира', money.format(order.offeredPrice)],
  ];
  render(initial, 'Загружаем аналитику…');
  try {
    const response = await fetch(
      `/api/orders/${encodeURIComponent(order.id)}/analytics`,
      {
        headers: {Authorization: `Bearer ${token}`},
        signal: request.signal,
      },
    );
    if (!response.ok) {
      throw new Error('Analytics unavailable');
    }
    const data: OrderAnalytics = await response.json();
    if (current?.request === request) {
      renderData(data);
    }
  } catch {
    if (current?.request === request) {
      render(initial, 'Не удалось загрузить аналитику заказа.');
    }
  }
}

/** Connects an order button to pointer, keyboard, and touch interactions. */
export function bindOrderAnalytics(
  button: HTMLButtonElement,
  order: DashboardOrderFrame,
) {
  let pointerType: string | null = null;
  button.addEventListener('pointerenter', (event) => {
    if (event.pointerType !== 'touch') {
      void show(button, order, 'hover');
    }
  });
  button.addEventListener('pointerleave', () => {
    if (current?.button === button && current.mode === 'hover') {
      hideOrderAnalytics();
    }
  });
  button.addEventListener('pointerdown', (event) => {
    pointerType = event.pointerType;
  });
  button.addEventListener('pointercancel', () => {
    pointerType = null;
  });
  button.addEventListener('focus', () => {
    if (!pointerType && !updatingRows) {
      void show(button, order, 'focus');
    }
  });
  button.addEventListener('blur', () => {
    if (
      current?.button === button &&
      current.mode === 'focus' &&
      !updatingRows
    ) {
      hideOrderAnalytics();
    }
  });
  button.addEventListener('click', () => {
    const touch = pointerType === 'touch';
    pointerType = null;
    if (!touch) {
      return;
    }
    if (current?.id === order.id && current.mode === 'touch') {
      hideOrderAnalytics();
    } else {
      void show(button, order, 'touch');
    }
  });
}

/** Replaces order rows and restores the open popover and keyboard focus. */
export function replaceOrderAnalyticsRows(
  list: HTMLElement,
  rows: DocumentFragment,
  buttons: ReadonlyMap<string, HTMLButtonElement>,
) {
  updatingRows = true;
  try {
    list.replaceChildren(rows);
    restoreOrderAnalytics(buttons);
  } finally {
    updatingRows = false;
  }
}

function restoreOrderAnalytics(
  buttons: ReadonlyMap<string, HTMLButtonElement>,
) {
  if (!current) {
    return;
  }
  const button = buttons.get(current.id);
  if (!button) {
    hideOrderAnalytics();
    return;
  }
  current.button = button;
  if (current.mode === 'focus') {
    button.focus({preventScroll: true});
  }
  position();
}

document.addEventListener('keydown', (event) => {
  if (current && event.key === 'Escape') {
    hideOrderAnalytics();
  }
});
document.addEventListener('pointerdown', (event) => {
  if (
    current?.mode === 'touch' &&
    event.target instanceof Node &&
    !current.button.contains(event.target)
  ) {
    hideOrderAnalytics();
  }
});
window.addEventListener('scroll', position, {passive: true, capture: true});
window.addEventListener('resize', position);
