import type {DashboardOrderFrame} from './orders.js';
import {clock, replayDate} from './format.js';
import type {PricingStats} from './pricing-view.js';
import {renderPricing} from './pricing-view.js';

const pricing = document.querySelector<HTMLElement>('#pricing')!;
const pricingTime = document.querySelector<HTMLElement>('#pricing-time')!;
const pricingStatus = document.querySelector<HTMLElement>('#pricing-status')!;
const pricingData = document.querySelector<HTMLElement>('#pricing-data')!;
const pricingLive = document.querySelector<HTMLElement>('#pricing-live')!;
const pricingRefresh = document.querySelector<HTMLElement>('#pricing-refresh')!;
const pricingRoute =
  document.querySelector<HTMLSelectElement>('#pricing-route')!;
const pricingZone = document.querySelector<HTMLSelectElement>('#pricing-zone')!;

const PRICING_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

let pinnedOrder: DashboardOrderFrame | undefined;
let preferredRoute: string | undefined;
let preferredZone: string | undefined;
let pricingRequest: AbortController | undefined;
let pricingKey: string | undefined;
let latestOrder: DashboardOrderFrame | undefined;
let token: string | undefined;
let lastPricingRequestAt = -Infinity;
let pricingRefreshTimer: number | undefined;

function cancelPricingRefresh() {
  window.clearTimeout(pricingRefreshTimer);
  pricingRefreshTimer = undefined;
}

/** Привязывает статистику к закреплённому заказу или к самому позднему заказу по времени симуляции. */
async function updatePricing(force = false) {
  cancelPricingRefresh();
  const order = pinnedOrder ?? latestOrder;
  const at = order?.createdAt;
  pricingLive.hidden = !pinnedOrder;
  pricingRefresh.hidden = !at;
  if (!order || !at) {
    resetPricingRequest();
    pricingTime.textContent = '';
    pricingStatus.textContent = 'Ожидаем заказ с исходным временем симулятора.';
    return;
  }

  const time = new Date(at);
  const hourStart = new Date(time);
  hourStart.setUTCMinutes(0, 0, 0);
  const slotStart = new Date(time);
  slotStart.setUTCMinutes(Math.floor(time.getUTCMinutes() / 15) * 15, 0, 0);
  const day = [0, 6].includes(time.getUTCDay()) ? 'выходной' : 'будний день';
  const interval = (start: Date, minutes: number) =>
    `${clock.format(start)}–${clock.format(start.getTime() + minutes * 60000)}`;
  pricingTime.textContent = `${replayDate.format(time)} · ${day} · маршрут ${interval(hourStart, 60)} · зона ${interval(slotStart, 15)}`;

  const [from, to]: [string, string] =
    preferredRoute === undefined
      ? [order.pickup, order.destination]
      : JSON.parse(preferredRoute);
  const zone = preferredZone ?? order.pickup;
  // Статистика привязана к типу дня и слоту. Заказы в том же слоте обновляют время без повторной загрузки.
  const key = JSON.stringify([day, clock.format(slotStart), from, to, zone]);
  if (!force && pricingKey === key) {
    return;
  }
  pricingKey = key;
  lastPricingRequestAt = performance.now();
  // Старый запрос больше не нужен после смены среза или фильтра.
  pricingRequest?.abort();
  const request = new AbortController();
  pricingRequest = request;
  pricingStatus.textContent = 'Загружаем статистику…';
  pricingData.hidden = true;

  const query = new URLSearchParams({at});
  for (const [name, value] of Object.entries({from, to, zone})) {
    if (value.length <= 32 && !value.includes('\0')) {
      query.set(name, value);
    }
  }

  try {
    const response = await fetch(`/api/pricing?${query}`, {
      headers: {Authorization: `Bearer ${token}`},
      signal: request.signal,
    });
    if (response.status === 503) {
      if (pricingRequest !== request) {
        return;
      }
      pricingStatus.textContent =
        'Таблицы статистики ещё не созданы. Запустите пересчёт цен и обновите панель.';
      return;
    }
    if (!response.ok) {
      throw new Error('Pricing request failed');
    }
    const stats: PricingStats = await response.json();
    if (pricingRequest !== request) {
      return;
    }
    const slot = time.getUTCHours() * 4 + Math.floor(time.getUTCMinutes() / 15);
    renderPricing(stats, slot, pricingRoute, pricingZone);
    pricingStatus.textContent = '';
    pricingData.hidden = false;
  } catch {
    if (pricingRequest !== request) {
      return;
    }
    pricingStatus.textContent = 'Не удалось загрузить статистику.';
  }
}

function resetPricingRequest() {
  cancelPricingRefresh();
  pricingRequest?.abort();
  pricingRequest = undefined;
  pricingKey = undefined;
  lastPricingRequestAt = -Infinity;
  pricingData.hidden = true;
}

function refreshLivePricing() {
  cancelPricingRefresh();
  const remaining =
    lastPricingRequestAt + PRICING_REFRESH_INTERVAL_MS - performance.now();
  if (latestOrder && remaining > 0) {
    pricingRefreshTimer = window.setTimeout(
      refreshLivePricing,
      Math.ceil(remaining),
    );
    return;
  }
  void updatePricing();
}

pricingLive.addEventListener('click', () => {
  pinnedOrder = preferredRoute = preferredZone = undefined;
  void updatePricing();
});
pricingRefresh.addEventListener('click', () => void updatePricing(true));
pricingRoute.addEventListener('change', () => {
  preferredRoute = pricingRoute.value;
  void updatePricing();
});
pricingZone.addEventListener('change', () => {
  preferredZone = pricingZone.value;
  void updatePricing();
});

/** Uses a specific replay order to select the pricing interval. */
export function pinPricingOrder(order: DashboardOrderFrame) {
  pinnedOrder = order;
  preferredRoute = preferredZone = undefined;
  void updatePricing();
  pricing.scrollIntoView({block: 'start'});
  pricingLive.focus({preventScroll: true});
}

/** Shows pricing for the latest replay order or the pinned order. */
export function showPricing(
  order: DashboardOrderFrame | undefined,
  sessionToken: string,
) {
  latestOrder = order;
  token = sessionToken;
  pricing.hidden = false;
  if (!pinnedOrder && (!latestOrder || pricingRefreshTimer === undefined)) {
    refreshLivePricing();
  }
}

/** Returns pricing to the most recent replay order. */
export function resetPricingPin() {
  pinnedOrder = undefined;
  void updatePricing();
}

/** Hides the pricing panel and cancels its active request. */
export function hidePricing() {
  pricing.hidden = true;
  pinnedOrder =
    preferredRoute =
    preferredZone =
    latestOrder =
    token =
      undefined;
  resetPricingRequest();
}
