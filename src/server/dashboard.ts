import {languageEnabled} from '../assistant/language/inference.js';
import type {RawData, WebSocket} from 'ws';
import {clearOrderHistory, listDashboardOrders} from '../orders/queries.js';
import {listShiftEvents} from '../shifts.js';
import {dashboardAuthorized, dashboardConfigured, isRecord} from './auth.js';
import {dashboardLlmSession, dashboardLlmTestMode} from './dashboard-llm.js';
import {pool} from './database.js';
import {refreshSessions, send, startSession} from './session.js';

/** Reads the order and shift data broadcast to the dashboard. */
export async function dashboardSnapshot() {
  const [orders, shiftEvents] = await Promise.all([
    listDashboardOrders(pool),
    listShiftEvents(pool),
  ]);
  return {orders, shiftEvents};
}

/** Проверяет токен в первом сообщении, прежде чем отправить заказы и принять команды панели. */
export function startDashboard(ws: WebSocket) {
  ws.on('error', () => ws.terminate());
  if (!dashboardConfigured) {
    ws.close(4403, 'Dashboard is not configured');
    return;
  }
  const timeout = setTimeout(() => ws.terminate(), 5000);
  ws.once('close', () => clearTimeout(timeout));
  ws.once('message', (payload, binary) => {
    clearTimeout(timeout);
    const data = readDashboardMessage(payload, binary);
    if (data?.type !== 'dashboard.auth' || !dashboardAuthorized(data.token)) {
      ws.close(4401, 'Invalid dashboard token');
      return;
    }
    const disconnect = new AbortController();
    ws.once('close', () => disconnect.abort());
    const llm = dashboardLlmSession(disconnect.signal);
    startSession(
      ws,
      async () => ({
        type: 'dashboard.snapshot',
        ...(await dashboardSnapshot()),
        llm_test_mode: dashboardLlmTestMode,
        llm_language_enabled: dashboardLlmTestMode && languageEnabled,
      }),
      async (command, isBinary) => {
        const message = readDashboardMessage(command, isBinary);
        if (
          typeof message?.type === 'string' &&
          message.type.startsWith('dashboard.llm.')
        ) {
          send(ws, await llm(message));
          return;
        }
        if (message?.type !== 'dashboard.clear') {
          send(ws, {
            type: 'error',
            code: 'unknown_action',
            message: 'Unknown dashboard action',
          });
          return;
        }
        try {
          await clearOrderHistory(pool);
          send(ws, {type: 'dashboard.cleared'});
          refreshSessions();
        } catch (error) {
          console.error(
            'Dashboard clear failed:',
            error instanceof Error ? error.message : error,
          );
          send(ws, {
            type: 'error',
            code: 'internal_error',
            message: 'Could not clear orders',
          });
        }
      },
    );
  });
}

function readDashboardMessage(payload: RawData, binary: boolean) {
  if (binary || !Buffer.isBuffer(payload)) {
    return undefined;
  }
  try {
    const data: unknown = JSON.parse(payload.toString('utf8'));
    if (isRecord(data)) {
      return data;
    }
  } catch {
    return undefined;
  }
}
