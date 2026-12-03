import {WebSocket} from 'ws';
import type {RawData} from 'ws';
import type {Actor} from '../domain/request.js';
import type {OrderSnapshot} from '../orders/types.js';
import type {dashboardSnapshot} from './dashboard.js';

type ServerMessage =
  | {type: 'session.ready'; actor: Actor}
  | {type: 'orders.snapshot'; orders: OrderSnapshot[]}
  | ({type: 'dashboard.snapshot'; admin?: boolean} & Awaited<
      ReturnType<typeof dashboardSnapshot>
    >)
  | {type: 'dashboard.cleared'}
  | {type: 'ack'; requestId: string; orders: OrderSnapshot[]}
  | {type: 'ack'; requestId: string; orderId: string}
  | {type: 'ack'; requestId: string; active: boolean}
  | {type: 'error'; requestId?: string; code: string; message: string};

interface Session {
  heartbeat(): void;
  refresh(): Promise<void>;
}

const sessions = new Set<Session>();

/** Schedules an updated snapshot for active WebSocket sessions. */
export function refreshSessions() {
  for (const session of sessions) {
    void session.refresh();
  }
}

/** Sends a JSON frame while the WebSocket is open. */
export function send(
  ws: WebSocket,
  message: ServerMessage | Record<string, unknown>,
) {
  if (ws.readyState !== WebSocket.OPEN) {
    return;
  }
  if (ws.bufferedAmount > 1024 * 1024) {
    ws.terminate();
    return;
  }
  ws.send(JSON.stringify(message));
}

/** Поддерживает соединение, обрабатывает команды в порядке поступления и отправляет актуальные снимки. */
export function startSession(
  ws: WebSocket,
  snapshot: (() => Promise<ServerMessage>) | undefined,
  receiveMessage: (payload: RawData, binary: boolean) => Promise<void>,
  ready?: ServerMessage,
  options: {concurrent?: boolean; maxPending?: number} = {},
) {
  let alive = true;
  let pending = 0;
  // Бинарные аудиокадры мелкие и приходят часто, поэтому у них свой лимит.
  let pendingBinary = 0;
  let commands = Promise.resolve();
  let refreshing = false;
  let dirty = false;
  const session: Session = {
    heartbeat() {
      if (!alive) {
        return ws.terminate();
      }
      alive = false;
      ws.ping();
    },
    async refresh() {
      if (!snapshot) {
        return;
      }
      dirty = true;
      // Если данные меняются во время чтения снимка, цикл прочитает их ещё раз после отправки.
      if (refreshing) {
        return;
      }
      refreshing = true;
      try {
        while (dirty && ws.readyState === WebSocket.OPEN) {
          dirty = false;
          send(ws, await snapshot());
        }
      } catch (error) {
        console.error(
          'Snapshot failed:',
          error instanceof Error ? error.message : error,
        );
        ws.close(1011, 'Order sync failed');
      } finally {
        refreshing = false;
      }
    },
  };

  sessions.add(session);
  ws.on('pong', () => {
    alive = true;
  });
  ws.on('error', (error) => console.error('WebSocket error:', error.message));
  ws.on('close', () => sessions.delete(session));
  ws.on('message', (payload, binary) => {
    if (binary ? pendingBinary >= 128 : pending >= (options.maxPending ?? 16)) {
      ws.close(1008, 'Too many pending commands');
      return;
    }
    if (binary) {
      pendingBinary += 1;
    } else {
      pending += 1;
    }
    const run = async () => {
      if (ws.readyState === WebSocket.OPEN) {
        await receiveMessage(payload, binary);
      }
    };
    // Обычное соединение обрабатывает команды по очереди. Сервисное ведёт
    // собственные очереди по водителям и вызывает обработчик сразу.
    const task = options.concurrent
      ? run().catch((error) =>
          console.error(
            'WebSocket command failed:',
            error instanceof Error ? error.message : error,
          ),
        )
      : (commands = commands.then(run));
    void task.finally(() => {
      if (binary) {
        pendingBinary -= 1;
      } else {
        pending -= 1;
      }
    });
  });
  if (ready) {
    send(ws, ready);
  }
  void session.refresh();
}

const heartbeat = setInterval(() => {
  for (const session of sessions) {
    session.heartbeat();
  }
}, 30000);
heartbeat.unref();
