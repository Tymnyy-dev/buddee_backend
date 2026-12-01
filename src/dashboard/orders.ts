import type {DashboardOrder} from '../orders/types.js';
import {date, driverLabel, money, replayDate} from './format.js';
import {
  bindOrderAnalytics,
  replaceOrderAnalyticsRows,
} from './order-analytics.js';
import {pinPricingOrder} from './pricing.js';

const filter = document.querySelector<HTMLSelectElement>('#filter')!;
const count = document.querySelector<HTMLElement>('#count')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
const orderList = document.querySelector<HTMLElement>('#orders')!;
const pagination = document.querySelector<HTMLElement>('#orders-pagination')!;
const pageLabel = document.querySelector<HTMLElement>('#orders-page')!;
const previous = document.querySelector<HTMLButtonElement>('#orders-prev')!;
const next = document.querySelector<HTMLButtonElement>('#orders-next')!;
const template = document.querySelector<HTMLTemplateElement>('#order')!;
const bidTemplate = document.querySelector<HTMLTemplateElement>('#bid')!;

/** Order snapshot with the creation timestamp serialized for the browser. */
export type DashboardOrderFrame = Omit<DashboardOrder, 'createdAt'> & {
  createdAt: string;
};

const statusLabels = {
  open: 'Открыт',
  assigned: 'Назначен',
  completed: 'Завершён',
  cancelled: 'Отменён',
};

const PAGE_SIZE = 25;
let orders: DashboardOrderFrame[] = [];
let page = 1;

function renderBids(order: DashboardOrderFrame, list: HTMLElement) {
  for (const bid of order.responses) {
    const row = bidTemplate.content.cloneNode(true) as DocumentFragment;
    const field = (name: string) =>
      row.querySelector<HTMLElement>(`[data-bid="${name}"]`)!;
    field('driver').textContent = driverLabel(bid.driverId);
    field('price').textContent = money.format(Number(bid.price));
    field('decision').textContent =
      bid.driverId === order.driverId
        ? 'Выбран пассажиром'
        : bid.decision === 'accept'
          ? 'Цена пассажира'
          : 'Встречная цена';
    const time = row.querySelector('time')!;
    time.dateTime = bid.updatedAt;
    time.textContent = (bid.replayed ? replayDate : date).format(
      new Date(bid.updatedAt),
    );
    list.append(row);
  }
}

/** Обновляет ленту по текущему фильтру и сохраняет раскрытые торги при получении нового снимка. */
export function renderOrders() {
  const status = filter.value;
  const filtered = status
    ? orders.filter((order) => order.status === status)
    : orders;
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  page = Math.min(page, pageCount);
  const start = (page - 1) * PAGE_SIZE;
  const visible = filtered.slice(start, start + PAGE_SIZE);
  count.textContent = visible.length
    ? `${start + 1}–${start + visible.length} из ${filtered.length}`
    : '0 заказов';
  pagination.hidden = pageCount === 1;
  const label = `Страница ${page} из ${pageCount}`;
  if (pageLabel.textContent !== label) {
    pageLabel.textContent = label;
  }
  previous.disabled = page === 1;
  next.disabled = page === pageCount;
  empty.hidden = visible.length > 0;
  empty.textContent = filter.value
    ? 'Нет заказов с этим статусом.'
    : 'Доступных заказов пока нет.';

  const rows = document.createDocumentFragment();
  const analyticsButtons = new Map<string, HTMLButtonElement>();
  const expanded = new Set(
    Array.from(
      orderList.querySelectorAll<HTMLDetailsElement>('details[open]'),
      (details) => details.dataset.id,
    ),
  );
  for (const order of visible) {
    const row = template.content.cloneNode(true) as DocumentFragment;
    const field = (name: string) =>
      row.querySelector<HTMLElement>(`[data-field="${name}"]`)!;
    field('pickup').textContent = order.pickup;
    field('destination').textContent = order.destination;
    field('offered').textContent = money.format(order.offeredPrice);
    field('final').textContent =
      order.finalPrice === null ? '—' : money.format(order.finalPrice);
    field('driver').textContent = order.driverId
      ? driverLabel(order.driverId)
      : '—';
    field('status').textContent = statusLabels[order.status] ?? order.status;
    field('status').dataset.status = order.status;
    const time = row.querySelector('time')!;
    time.dateTime = order.createdAt;
    time.textContent = (order.replayed ? replayDate : date).format(
      new Date(order.createdAt),
    );
    const analyticsButton =
      row.querySelector<HTMLButtonElement>('.order-info')!;
    analyticsButtons.set(order.id, analyticsButton);
    bindOrderAnalytics(analyticsButton, order);
    const pricingButton = field('pricing');
    pricingButton.hidden = !order.replayed;
    pricingButton.addEventListener('click', () => pinPricingOrder(order));
    const details = row.querySelector('details')!;
    details.dataset.id = order.id;
    details.hidden = order.responses.length === 0;
    details.open = expanded.has(order.id);
    field('bids-title').textContent = `Торги (${order.responses.length})`;
    renderBids(order, field('bids'));
    rows.append(row);
  }
  replaceOrderAnalyticsRows(orderList, rows, analyticsButtons);
}

/** Replaces the visible order snapshot and renders the current page. */
export function setOrders(nextOrders: DashboardOrderFrame[]) {
  orders = nextOrders;
  renderOrders();
}

/** Returns the first replay order from the newest-first snapshot. */
export function latestReplayOrder() {
  return orders.find((order) => order.replayed);
}

/** Resets the status filter and returns pagination to its first page. */
export function resetOrderFilter() {
  filter.value = '';
  page = 1;
}

filter.addEventListener('change', () => {
  page = 1;
  renderOrders();
});

previous.addEventListener('click', () => {
  page -= 1;
  renderOrders();
});

next.addEventListener('click', () => {
  page += 1;
  renderOrders();
});
