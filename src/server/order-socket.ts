import type {RawData, WebSocket} from 'ws';
import {RequestError} from '../domain/request.js';
import type {Actor, Command} from '../domain/request.js';
import {changeOrder} from '../orders/mutations.js';
import {listOrders} from '../orders/queries.js';
import {changeShift, shiftStatus} from '../shifts.js';
import {stopReplay} from './replay-http.js';
import {isRecord} from './auth.js';
import {pool} from './database.js';
import {refreshSessions, send, startSession} from './session.js';

/** Attaches the authenticated order protocol to an upgraded connection. */
export function startOrderSocket(ws: WebSocket, actor: Actor) {
  startSession(
    ws,
    async () => ({
      type: 'orders.snapshot',
      orders: await listOrders(pool, actor),
    }),
    (payload, binary) => receive(ws, actor, payload, binary),
    {type: 'session.ready', actor},
  );
}

function isCommand(value: unknown): value is Command {
  return (
    isRecord(value) &&
    typeof value.type === 'string' &&
    typeof value.requestId === 'string' &&
    value.requestId.length > 0 &&
    value.requestId.length <= 80
  );
}

async function receive(
  ws: WebSocket,
  actor: Actor,
  payload: RawData,
  binary: boolean,
) {
  let requestId: string | undefined;
  try {
    if (binary || !Buffer.isBuffer(payload)) {
      throw new RequestError('invalid_message', 'Expected a JSON text frame');
    }
    const data: unknown = JSON.parse(payload.toString('utf8'));
    if (!isCommand(data)) {
      throw new RequestError('invalid_message', 'Expected type and requestId');
    }
    requestId = data.requestId;
    if (data.type === 'orders.list') {
      send(ws, {type: 'ack', requestId, orders: await listOrders(pool, actor)});
      return;
    }
    if (
      data.type === 'shift.status' ||
      data.type === 'shift.start' ||
      data.type === 'shift.end'
    ) {
      if (data.type === 'shift.status') {
        send(ws, {
          type: 'ack',
          requestId,
          active: await shiftStatus(pool, actor),
        });
      } else {
        const active = data.type === 'shift.start';
        await changeShift(pool, actor, active);
        if (!active) await stopReplay();
        send(ws, {type: 'ack', requestId, active});
        refreshSessions();
      }
      return;
    }
    const orderId = await changeOrder(pool, actor, data);
    send(ws, {type: 'ack', requestId, orderId});
    refreshSessions();
  } catch (error) {
    if (error instanceof SyntaxError) {
      error = new RequestError('invalid_json', 'Invalid JSON');
    }
    if (error instanceof RequestError) {
      send(ws, {
        type: 'error',
        requestId,
        code: error.code,
        message: error.message,
      });
    } else {
      console.error(
        'Request failed:',
        error instanceof Error ? error.message : error,
      );
      send(ws, {
        type: 'error',
        requestId,
        code: 'internal_error',
        message: 'Request failed',
      });
    }
  }
}
