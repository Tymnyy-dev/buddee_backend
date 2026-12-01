import type {LlmDashboardMessage} from './llm-tools.js';
import type {DashboardOrderFrame} from './orders.js';
import type {ShiftEvent} from './shifts.js';
import {
  connectLlmDashboard,
  disconnectLlmDashboard,
  handleLlmDashboardMessage,
} from './llm-tools.js';
import {hideOrderAnalytics, setOrderAnalyticsToken} from './order-analytics.js';
import {setAnalyticsVisible} from './analytics.js';
import {
  latestReplayOrder,
  renderOrders,
  resetOrderFilter,
  setOrders,
} from './orders.js';
import {hidePricing, resetPricingPin, showPricing} from './pricing.js';
import {renderShifts, resetShifts, shifts} from './shifts.js';

const login = document.querySelector<HTMLFormElement>('#login')!;
const tokenInput = document.querySelector<HTMLInputElement>('#token')!;
const connectButton = login.querySelector('button')!;
const exit = document.querySelector<HTMLButtonElement>('#exit')!;
const feed = document.querySelector<HTMLElement>('#feed')!;
const connection = document.querySelector<HTMLElement>('#connection')!;
const clearButton = document.querySelector<HTMLButtonElement>('#clear')!;
const clearResult = document.querySelector<HTMLElement>('#clear-result')!;
const tabs = document.querySelector<HTMLElement>('#dashboard-tabs')!;
const ordersPanel = document.querySelector<HTMLElement>('#orders-panel')!;
const ordersTab = document.querySelector<HTMLElement>('#orders-tab')!;
const analyticsTab = document.querySelector<HTMLElement>('#analytics-tab')!;
const heading = document.querySelector<HTMLElement>('h1')!;
interface Session {
  token: string;
  retryDelay: number;
  socket?: WebSocket;
  retryTimer?: number;
  connectionTimer?: number;
  clearTimer?: number;
}

type DashboardMessage =
  | LlmDashboardMessage
  | {
      type: 'dashboard.snapshot';
      orders: DashboardOrderFrame[];
      shiftEvents: ShiftEvent[];
      llm_test_mode?: boolean;
      llm_language_enabled?: boolean;
    }
  | {type: 'dashboard.cleared' | 'error'};

let session: Session | undefined;

const llmTab = document.querySelector<HTMLElement>('#llm-tab')!;
const llmPanel = document.querySelector<HTMLElement>('#llm-panel')!;

function showTab(tab: 'orders' | 'analytics' | 'llm') {
  ordersTab.setAttribute('aria-pressed', String(tab === 'orders'));
  analyticsTab.setAttribute('aria-pressed', String(tab === 'analytics'));
  llmTab.setAttribute('aria-pressed', String(tab === 'llm'));
  heading.textContent =
    tab === 'llm'
      ? 'Функции для LLM'
      : tab === 'analytics'
        ? 'Аналитика'
        : 'Заказы';
  ordersPanel.hidden = tab !== 'orders';
  llmPanel.hidden = tab !== 'llm';
  if (tab !== 'orders') {
    hideOrderAnalytics();
  }
  setAnalyticsVisible(tab === 'analytics', session?.token);
}

ordersTab.addEventListener('click', () => showTab('orders'));
analyticsTab.addEventListener('click', () => showTab('analytics'));
llmTab.addEventListener('click', () => showTab('llm'));

function setConnection(state: '' | 'live' | 'error', message: string) {
  connection.dataset.state = state;
  connection.textContent = message;
}

function disconnect(message = '') {
  if (session) {
    clearTimeout(session.retryTimer);
    clearTimeout(session.connectionTimer);
    clearTimeout(session.clearTimer);
    session.socket?.close();
  }
  session = undefined;
  setOrderAnalyticsToken(undefined);
  tabs.hidden = true;
  showTab('orders');
  disconnectLlmDashboard(true);
  resetOrderFilter();
  setOrders([]);
  feed.hidden = true;
  shifts.hidden = true;
  hidePricing();
  resetShifts();
  clearResult.hidden = true;
  clearButton.disabled = false;
  exit.hidden = true;
  login.hidden = false;
  tokenInput.value = '';
  connectButton.disabled = false;
  setConnection(message ? 'error' : '', message);
  tokenInput.focus();
}

function showClearResult(message: string) {
  clearResult.textContent = message;
  clearResult.hidden = false;
}

/** Подключает панель к ленте заказов и повторяет подключение с растущей задержкой после обрыва. */
function connect(current: Session) {
  const url = new URL('/dashboard/ws', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  current.socket = socket;
  current.connectionTimer = window.setTimeout(() => socket.close(), 8000);

  socket.addEventListener('open', () => {
    if (session === current) {
      socket.send(
        JSON.stringify({type: 'dashboard.auth', token: current.token}),
      );
    }
  });

  socket.addEventListener('message', (event) => {
    if (session !== current) {
      return;
    }
    const message: DashboardMessage = JSON.parse(event.data);
    if (
      message.type === 'dashboard.llm.result' ||
      message.type === 'dashboard.llm.error'
    ) {
      handleLlmDashboardMessage(message);
      return;
    }
    if (message.type === 'dashboard.snapshot') {
      connectLlmDashboard(
        socket,
        message.llm_test_mode === true,
        message.llm_language_enabled === true,
      );
      clearTimeout(current.connectionTimer);
      current.retryDelay = 1000;
      setOrderAnalyticsToken(current.token);
      setOrders(message.orders);
      renderShifts(message.shiftEvents);
      showPricing(latestReplayOrder(), current.token);
      setConnection('live', 'Подключено');
      clearButton.disabled = current.clearTimer !== undefined;
      if (feed.hidden) {
        tabs.hidden = false;
        login.hidden = true;
        exit.hidden = false;
        feed.hidden = false;
        shifts.hidden = false;
        tokenInput.value = '';
        exit.focus();
      }
    }
    if (
      current.clearTimer !== undefined &&
      (message.type === 'dashboard.cleared' || message.type === 'error')
    ) {
      clearTimeout(current.clearTimer);
      current.clearTimer = undefined;
      clearButton.disabled = false;
      if (message.type === 'dashboard.cleared') {
        resetOrderFilter();
        resetPricingPin();
        renderOrders();
        showClearResult('История заказов очищена.');
      } else {
        showClearResult(
          'Не удалось подтвердить очистку. Проверьте список заказов.',
        );
      }
    }
  });

  socket.addEventListener('close', (event) => {
    if (session !== current) {
      return;
    }
    disconnectLlmDashboard();
    clearTimeout(current.connectionTimer);
    if (current.clearTimer !== undefined) {
      clearTimeout(current.clearTimer);
      current.clearTimer = undefined;
      showClearResult(
        'Не удалось подтвердить очистку. Проверьте список после подключения.',
      );
    }
    clearButton.disabled = true;
    if (event.code === 4401) {
      disconnect('Токен недействителен. Проверьте его и попробуйте снова.');
      return;
    }
    if (event.code === 4403) {
      disconnect(
        'Доступ к панели не настроен. Задайте DASHBOARD_TOKEN на сервере.',
      );
      return;
    }
    if (feed.hidden) {
      disconnect('Не удалось подключиться к панели. Попробуйте снова.');
      return;
    }
    setConnection('error', 'Связь прервана. Повторяем подключение…');
    current.retryTimer = window.setTimeout(
      () => connect(current),
      current.retryDelay,
    );
    current.retryDelay = Math.min(current.retryDelay * 2, 10000);
  });
}

clearButton.addEventListener('click', () => {
  const current = session;
  const socket = current?.socket;
  if (
    !current ||
    socket?.readyState !== WebSocket.OPEN ||
    clearButton.disabled ||
    !window.confirm(
      'Удалить все заказы и отклики? Восстановить их будет нельзя.',
    )
  ) {
    return;
  }

  clearButton.disabled = true;
  clearResult.hidden = true;
  current.clearTimer = window.setTimeout(() => socket.close(), 8000);
  socket.send(JSON.stringify({type: 'dashboard.clear'}));
});

login.addEventListener('submit', (event) => {
  event.preventDefault();
  const token = tokenInput.value.trim();
  if (!token || session) {
    return;
  }
  session = {token, retryDelay: 1000};
  connectButton.disabled = true;
  setConnection('', 'Подключение…');
  connect(session);
});
exit.addEventListener('click', () => disconnect());
