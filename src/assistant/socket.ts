import type {Actor} from '../domain/request.js';
import type {IncomingMessage} from 'node:http';
import type {RawData, WebSocket} from 'ws';
import {send, startSession} from '../server/session.js';
import {InvalidInput, record, timestamp} from './input.js';
import {audioErrorReply, audioUnsupported} from './commands/audio.js';
import {AudioError} from './speech/errors.js';
import {speechEnabled} from './speech/transcribe.js';
import {DriverSession, failureReply} from './driver-session.js';
import {checkOwnDriverId, parseDriverId, serviceActor} from './driver-id.js';
import {SessionPool} from './session-pool.js';

const origins = new Set(
  (
    process.env.DRIVEE_ALLOWED_ORIGINS ??
    'http://localhost:5173,http://127.0.0.1:5173'
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
);

/** Checks an upgrade request against the Drivee origin allowlist. */
export function driveeOriginAllowed(request: IncomingMessage) {
  const origin = request.headers.origin;
  return origin !== undefined && origins.has(origin);
}

/** Most drivers a single service connection keeps state for. */
const serviceDriverLimit = 1000;
/** Commands a service connection may leave unanswered at once. */
const servicePendingLimit = 256;

/**
 * Attaches the Drivee assistant protocol to an upgraded connection. With
 * `service`, the connection was authorized by the shared service token and
 * every message names its driver in `driver_id`.
 */
export function startAssistantSocket(
  ws: WebSocket,
  actor?: Actor,
  options: {service?: boolean} = {},
) {
  const service = options.service === true;
  let audioDriver: string | undefined;
  let orphanAudioErrorSent = false;
  const own = service
    ? undefined
    : new DriverSession(actor, (message) => send(ws, message));
  const pool = service
    ? new SessionPool(
        (id) =>
          new DriverSession(serviceActor(id), (message) =>
            send(ws, {...message, driver_id: id}),
          ),
        serviceDriverLimit,
        (id) => {
          if (audioDriver === id) {
            audioDriver = undefined;
          }
        },
      )
    : undefined;
  ws.once('close', () => {
    own?.close();
    pool?.closeAll();
  });

  function receive(raw: RawData, binary: boolean): Promise<void> {
    if (binary) {
      if (own) {
        own.handleBinary(raw);
        return Promise.resolve();
      }
      // Кадры без конверта относятся к водителю последнего audio_start.
      if (audioDriver === undefined) {
        if (!orphanAudioErrorSent) {
          send(
            ws,
            speechEnabled
              ? audioErrorReply(
                  new AudioError('audio_invalid', 'Запись не начата'),
                )
              : audioUnsupported(),
          );
        }
        orphanAudioErrorSent = true;
        return Promise.resolve();
      }
      const id = audioDriver;
      const session = pool!.get(id);
      return pool!.run(id, async () => session.handleBinary(raw));
    }
    let eventId: string | undefined;
    try {
      if (!Buffer.isBuffer(raw)) {
        throw new InvalidInput('Ожидается текстовый WebSocket-кадр');
      }
      const data = record(JSON.parse(raw.toString('utf8')));
      if (
        typeof data.event_id !== 'string' ||
        !data.event_id.trim() ||
        data.event_id.length > 128
      ) {
        throw new InvalidInput('Ожидается event_id');
      }
      eventId = data.event_id;
      if (typeof data.type !== 'string') {
        throw new InvalidInput('Ожидается тип команды');
      }
      const ts = timestamp(data.ts);
      if (own) {
        checkOwnDriverId(data.driver_id, actor);
        return own.handle(data, eventId, ts);
      }
      const id = parseDriverId(data.driver_id);
      if (data.type === 'audio_start') {
        audioDriver = id;
        orphanAudioErrorSent = false;
      }
      const session = pool!.get(id);
      const event = eventId;
      return pool!.run(id, () => session.handle(data, event, ts));
    } catch (error) {
      send(ws, failureReply(error, eventId));
      return Promise.resolve();
    }
  }

  startSession(
    ws,
    undefined,
    receive,
    undefined,
    service ? {concurrent: true, maxPending: servicePendingLimit} : {},
  );
}
