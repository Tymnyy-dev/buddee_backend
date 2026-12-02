import {languageEnabled} from '../assistant/language/inference.js';
import type {RawData, WebSocket} from 'ws';
import {clearOrderHistory, listDashboardOrders} from '../orders/queries.js';
import {listShiftEvents} from '../shifts.js';
import {dashboardAuthorized, isRecord} from './auth.js';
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

/** Opens the public dashboard and checks credentials for administrative commands. */
export function startDashboard(ws: WebSocket) {
  let admin = false;
  const disconnect = new AbortController();
  ws.once('close', () => disconnect.abort());
  const llm = dashboardLlmSession(disconnect.signal);
  startSession(
    ws,
    async () => ({
      type: 'dashboard.snapshot',
      ...(await dashboardSnapshot()),
      admin,
      llm_test_mode: admin && dashboardLlmTestMode,
      llm_language_enabled: admin && dashboardLlmTestMode && languageEnabled,
    }),
    async (command, isBinary) => {
      const message = readDashboardMessage(command, isBinary);
      if (message?.type === 'dashboard.auth') {
        admin = dashboardAuthorized(message.token);
        if (!admin) send(ws, {type: 'error', code: 'unauthorized', message: 'Invalid token'});
        refreshSessions();
        return;
      }
      if (!admin && (message?.type === 'dashboard.clear' ||
          (typeof message?.type === 'string' && message.type.startsWith('dashboard.llm.')))) {
        send(ws, {type: 'error', code: 'unauthorized', message: 'Token required'});
        return;
      }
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
