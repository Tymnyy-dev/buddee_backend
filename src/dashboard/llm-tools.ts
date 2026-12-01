import type {llmToolCatalog} from '../assistant/llm-tools.js';

type Tool = (typeof llmToolCatalog)[number];
type Action = 'list' | 'context' | 'ask' | 'call';

interface ResultFrame {
  type: string;
  payload: {
    status?: string;
    message?: string;
    data?: Record<string, unknown>;
    tools?: Tool[];
    text?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  };
}

/** Replies from the dashboard's assistant test session. */
export type LlmDashboardMessage =
  | {type: 'dashboard.llm.error'; requestId: string; message: string}
  | {
      type: 'dashboard.llm.result';
      requestId: string;
      active: boolean;
      frames: ResultFrame[];
    };

function select<T extends HTMLElement = HTMLElement>(id: string) {
  return document.querySelector<T>('#llm-' + id)!;
}
const info = select('connection');
const workspace = select('workspace');
const driver = select<HTMLInputElement>('driver');
const time = select<HTMLInputElement>('time');
const contextForm = select<HTMLFormElement>('context');
const apply = select<HTMLButtonElement>('apply-context');
const askForm = select<HTMLFormElement>('ask');
const askInput = select<HTMLInputElement>('phrase');
const askRun = select<HTMLButtonElement>('ask-run');
const callForm = select<HTMLFormElement>('call');
const search = select<HTMLInputElement>('search');
const functions = select<HTMLSelectElement>('function');
const description = select('description');
const argumentsBox = select('arguments');
const run = select<HTMLButtonElement>('run');
const status = select('result');
const output = select('json');
const copy = select<HTMLButtonElement>('copy');
const emptyResult = 'Выберите и вызовите функцию.';
let socket: WebSocket | undefined;
let enabled = false;
let languageEnabled = false;
let catalog: Tool[] = [];
let currentTool: Tool | undefined;
let pending: {requestId: string; action: Action; timer: number} | undefined;
let sequence = 0;
let active = false;

function localTime() {
  const date = new Date();
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 19);
}

function updateControls() {
  const ready = socket?.readyState === WebSocket.OPEN && enabled;
  run.disabled = !ready || !currentTool || Boolean(pending);
  askRun.disabled = !ready || !languageEnabled || Boolean(pending);
  apply.disabled = !ready || Boolean(pending);
  driver.disabled = !ready || Boolean(pending);
  info.textContent = !socket
    ? 'Связь прервана. После подключения примените контекст снова.'
    : !enabled
      ? 'Тестовый режим выключен. Для тестовой базы задайте DASHBOARD_LLM_TEST_MODE=1.'
      : active
        ? 'Контекст смены активен.'
        : 'Для функций смены и заказа примените контекст или начните тестовую смену.';
}

function showResult(text: string, data?: unknown, error = false) {
  status.textContent = text;
  status.dataset.error = String(error);
  output.hidden = data === undefined;
  output.textContent = data === undefined ? '' : JSON.stringify(data, null, 2);
  copy.disabled = output.hidden;
}

function request(action: Action, fields: Record<string, unknown> = {}) {
  if (!enabled || socket?.readyState !== WebSocket.OPEN || pending) {
    return;
  }
  const requestId = String(++sequence);
  pending = {
    requestId,
    action,
    timer: window.setTimeout(
      () => {
        pending = undefined;
        showResult(
          'Сервер ещё не подтвердил запрос. Проверьте результат перед повтором.',
          undefined,
          true,
        );
        updateControls();
      },
      action === 'ask' ? 185000 : 15000,
    ),
  };
  socket.send(
    JSON.stringify({type: 'dashboard.llm.' + action, requestId, ...fields}),
  );
  updateControls();
}

function selectTool() {
  const next = catalog.find((item) => item.name === functions.value);
  if (next === currentTool) {
    return;
  }
  currentTool = next;
  description.textContent = next?.description ?? 'Подходящих функций нет.';
  argumentsBox.replaceChildren();
  if (next) {
    const {properties, required} = next.parameters;
    for (const [name, schema] of Object.entries(properties)) {
      const label = document.createElement('label');
      label.textContent = name + (required.includes(name) ? ' *' : '');
      const input = document.createElement('input');
      input.name = name;
      input.required = required.includes(name);
      if (schema.type === 'integer') {
        input.type = 'number';
        input.step = '1';
        input.min = String(schema.minimum);
        input.max = String(schema.maximum);
      } else {
        input.type = 'text';
        input.minLength = schema.minLength;
        input.maxLength = schema.maxLength;
      }
      if (schema.type === 'integer' && schema.default !== undefined) {
        input.value = String(schema.default);
      } else if (name === 'time_zone') {
        input.value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      }
      label.append(input);
      if ('description' in schema && schema.description) {
        const help = document.createElement('span');
        help.className = 'label';
        help.textContent = schema.description;
        label.append(help);
      }
      argumentsBox.append(label);
    }
  }
  updateControls();
}

function renderCatalog() {
  const previous = functions.value;
  const query = search.value.trim().toLowerCase();
  const matches = catalog.filter((tool) =>
    (tool.name + ' ' + tool.description).toLowerCase().includes(query),
  );
  functions.replaceChildren(
    ...matches.map((tool) => new Option(tool.name, tool.name)),
  );
  if (matches.some((tool) => tool.name === previous)) {
    functions.value = previous;
  } else if (
    !query &&
    matches.some((tool) => tool.name === 'get_best_demand_zones')
  ) {
    functions.value = 'get_best_demand_zones';
  }
  selectTool();
  if (!matches.length) {
    description.textContent = catalog.length
      ? 'Подходящих функций нет.'
      : 'Каталог ещё не загружен.';
  }
}

function summarize(frame: ResultFrame | undefined) {
  const payload = frame?.payload;
  if (!payload) {
    return 'Сервер вернул пустой ответ.';
  }
  if (payload.message) {
    return payload.message + ' (' + payload.status + ')';
  }
  const labels: Readonly<Record<string, string>> = {
    ok: 'Выполнено',
    insufficient_data: 'Недостаточно данных',
    invalid_arguments: 'Неверные аргументы',
    shift_required: 'Нужен контекст активной смены',
    unauthorized: 'Укажите ID тестового водителя',
    unknown_zone: 'Зона не найдена',
    order_unavailable: 'Заказ недоступен',
    order_ambiguous: 'Уточните ID заказа',
    driver_busy: 'У водителя есть назначенный заказ',
    forbidden: 'Действие недоступно для этого водителя',
  };
  const data = payload.data ?? {};
  const amounts = {
    gross_earnings_rub: 'Выручка',
    average_order_price_rub: 'Средний чек',
    gross_income_per_hour_rub: 'Выручка в час',
    recommended_price_rub: 'Рекомендуемая цена',
    market_price_rub: 'Рыночная цена',
    minimum_target_price_rub: 'Минимальная целевая цена',
    net_income_rub: 'Чистый доход',
    net_hourly_income_rub: 'Чистый доход в час',
  };
  const metric = Object.entries(amounts).find(
    ([key]) => typeof data[key] === 'number',
  );
  const amount = metric && data[metric[0]];
  if (payload.status === 'ok' && metric && typeof amount === 'number') {
    return (
      metric[1] +
      ' · ' +
      new Intl.NumberFormat('ru-RU', {
        style: 'currency',
        currency: 'RUB',
      }).format(amount)
    );
  }
  if (payload.status === 'ok' && typeof data.active === 'boolean') {
    return data.active ? 'Смена начата.' : 'Смена завершена.';
  }
  return (
    (labels[payload.status ?? ''] ?? 'Ответ получен') + ' · ' + payload.status
  );
}

/** Applies the reply to the currently pending assistant request. */
export function handleLlmDashboardMessage(message: LlmDashboardMessage) {
  if (!pending || message.requestId !== pending.requestId) {
    return;
  }
  const {action, timer} = pending;
  clearTimeout(timer);
  pending = undefined;
  if (message.type === 'dashboard.llm.error') {
    showResult(message.message, message, true);
  } else if (message.type === 'dashboard.llm.result') {
    active = message.active;
    if (action === 'list') {
      catalog = message.frames[0]?.payload.tools ?? [];
      renderCatalog();
    } else if (action === 'context') {
      showResult('Контекст применён.');
    } else if (action === 'ask') {
      const answer = message.frames.find(
        (frame) => frame.type === 'assistant_message',
      );
      const picked = message.frames.find(
        (frame) => frame.type === 'llm_selected_tool',
      );
      const result = message.frames.find(
        (frame) => frame.type === 'llm_tool_result',
      );
      const selection = picked
        ? ' · ' +
          picked.payload.name +
          ' ' +
          JSON.stringify(picked.payload.arguments)
        : '';
      showResult(
        (answer?.payload.text ?? summarize(result)) + selection,
        message.frames,
        Boolean(result && result.payload.status !== 'ok'),
      );
    } else {
      showResult(
        summarize(message.frames[0]),
        message.frames,
        message.frames[0]?.payload.status !== 'ok',
      );
    }
  }
  updateControls();
}

/** Initializes assistant controls for the authenticated connection. */
export function connectLlmDashboard(
  connection: WebSocket,
  allowed: boolean,
  allowsLanguage: boolean,
) {
  if (socket === connection) {
    return;
  }
  socket = connection;
  enabled = allowed;
  languageEnabled = allowsLanguage;
  askForm.hidden = !allowsLanguage;
  workspace.hidden = !enabled;
  if (!time.value) {
    time.value = localTime();
  }
  updateControls();
  if (enabled) {
    request('list');
  }
}

/** Resets connection state and optionally clears the assistant form. */
export function disconnectLlmDashboard(logout = false) {
  socket = undefined;
  active = false;
  clearTimeout(pending?.timer);
  const wasPending = Boolean(pending);
  pending = undefined;
  if (logout) {
    enabled = false;
    workspace.hidden = true;
    catalog = [];
    search.value = '';
    askForm.reset();
    driver.value = '';
    time.value = '';
    contextForm.reset();
    showResult(emptyResult);
    renderCatalog();
  } else if (wasPending) {
    showResult(
      'Связь прервана до подтверждения запроса. Проверьте результат перед повтором.',
      undefined,
      true,
    );
  }
  updateControls();
}

driver.addEventListener('change', () => {
  contextForm.reset();
  active = false;
  showResult(emptyResult);
  if (enabled && socket?.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: 'dashboard.llm.select',
        requestId: String(++sequence),
        driver_id: driver.value.trim() || null,
      }),
    );
  }
  updateControls();
});

search.addEventListener('input', renderCatalog);
functions.addEventListener('change', selectTool);

contextForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const fields = new FormData(contextForm);
  const number = (name: string) =>
    fields.get(name) === '' ? null : Number(fields.get(name));
  const economics = {
    commissionRate: number('commissionRate'),
    costPerKm: number('costPerKm'),
    targetHourlyIncome: number('targetHourlyIncome'),
    additionalCosts: number('additionalCosts'),
  };
  const values = Object.values(economics);
  if (
    values.some((value) => value !== null) &&
    values.some((value) => value === null)
  ) {
    showResult('Заполните все четыре параметра экономики.', undefined, true);
    return;
  }
  if (economics.commissionRate !== null) {
    economics.commissionRate /= 100;
  }
  const orderId = number('order_id');
  request('context', {
    driver_id: driver.value.trim() || null,
    context: {
      economics: economics.commissionRate === null ? null : economics,
      order:
        orderId === null
          ? null
          : {
              order_id: orderId,
              pickup_m: number('pickup_m') ?? 0,
              pickup_duration_s: number('pickup_duration_s'),
              to_zone: number('to_zone'),
              trip_distance_m: number('trip_distance_m'),
              trip_duration_s: number('trip_duration_s'),
              passenger_price: number('passenger_price'),
            },
    },
  });
});

askForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!time.reportValidity() || !askInput.value.trim()) {
    return;
  }
  const ts = (
    time.value.length === 16 ? time.value + ':00' : time.value
  ).replace('T', ' ');
  showResult(
    'Обрабатывается запрос. Первая загрузка модели может занять до трёх минут.',
  );
  request('ask', {
    driver_id: driver.value.trim() || null,
    ts,
    payload: {
      text: askInput.value.trim(),
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  });
});

callForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!currentTool || !time.reportValidity()) {
    return;
  }
  const args: Record<string, number | string> = {};
  for (const input of argumentsBox.querySelectorAll('input')) {
    if (input.value !== '') {
      args[input.name] =
        input.type === 'number' ? input.valueAsNumber : input.value;
    }
  }
  const ts = (
    time.value.length === 16 ? time.value + ':00' : time.value
  ).replace('T', ' ');
  showResult('Выполняется…');
  request('call', {
    driver_id: driver.value.trim() || null,
    ts,
    payload: {name: currentTool.name, arguments: args},
  });
});

let copyTimer: number | undefined;
copy.addEventListener('click', async () => {
  let copied = false;
  try {
    await navigator.clipboard.writeText(output.textContent);
    copied = true;
  } catch {
    output.focus();
    const range = document.createRange();
    range.selectNodeContents(output);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    copied = document.execCommand('copy');
    if (copied) {
      selection?.removeAllRanges();
    }
  }
  copy.textContent = copied ? 'Скопировано' : 'JSON выделен';
  clearTimeout(copyTimer);
  copyTimer = window.setTimeout(() => {
    copy.textContent = 'Копировать JSON';
  }, 1200);
});
