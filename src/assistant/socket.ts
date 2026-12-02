import {InvalidPricingInput} from '../pricing/recommendation-input.js';
import type {Actor} from '../domain/request.js';
import type {IncomingMessage} from 'node:http';
import type {RawData, WebSocket} from 'ws';
import {send, startSession} from '../server/session.js';
import {ReplayPublisher, subscribeReplay} from './replay-feed.js';
import {AssistantContext} from './context.js';
import type {WireReply} from './context.js';
import {callLlmTool, listLlmTools} from './llm-tools.js';
import {isControlMutation} from './control.js';
import {InvalidInput, record, timestamp} from './input.js';
import {acceptBuddeeOffer, hideBuddeeOffer, hideBuddeeOffers, readBuddeeOrders} from './commands/buddee-orders.js';
import {
  audioErrorReply,
  audioUnsupported,
  recognize,
} from './commands/audio.js';
import {AudioSession} from './speech/audio-session.js';
import {AudioError} from './speech/errors.js';
import {speechEnabled} from './speech/transcribe.js';
import {driverStateChanged} from './commands/driver-state-changed.js';
import {
  commandText,
  driverUtterance,
  tryDriverUtterance,
} from './commands/driver-utterance.js';
import {feedUpdate} from './commands/feed-update.js';
import {notificationExpired} from './commands/notification-expired.js';
import {notification} from './commands/notification.js';
import {shiftEnd} from './commands/shift-end.js';
import {shiftStart} from './commands/shift-start.js';
import {answerConfirmation, handleLanguage} from './language/commands.js';
import {languageEnabled} from './language/inference.js';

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

type Handler = (
  context: AssistantContext,
  payload: Record<string, unknown>,
  ts: string,
) => WireReply[] | Promise<WireReply[]>;
const handlers = new Map<string, Handler>([
  ['shift_start', shiftStart],
  ['shift_end', shiftEnd],
  ['feed_update', feedUpdate],
  ['notification', notification],
  ['notification_expired', notificationExpired],
  ['driver_state_changed', driverStateChanged],
]);
const audioCommands = new Set(['audio_start', 'audio_end', 'audio_cancel']);

function audioPayload(value: unknown) {
  return value === undefined ? {} : record(value);
}

/** Attaches the Drivee assistant protocol to an upgraded connection. */
export function startAssistantSocket(ws: WebSocket, actor?: Actor) {
  const context = new AssistantContext();
  const replay = new ReplayPublisher();
  let unsubscribeReplay: (() => void) | undefined;
  ws.once('close', () => {
    unsubscribeReplay?.();
    replay.close();
  });
  let audioErrorSent = false;
  const disconnected = new AbortController();
  ws.once('close', () => disconnected.abort());
  const utteranceIds = new Set<string>();
  const audio = new AudioSession();
  ws.once('close', () => audio.dispose());
  /** Не отвечать на повтор команды, которая уже обработана. */
  function utteranceSeen(eventId: string) {
    return languageEnabled
      ? utteranceIds.has(eventId)
      : context.commandIds.has(eventId);
  }
  /**
   * Общий путь текстовой и голосовой команды водителя. Возвращает `null`,
   * если ответа не будет: повтор события или закрытое соединение.
   */
  async function utteranceReplies(
    eventId: string,
    body: Record<string, unknown>,
    ts: string,
  ): Promise<WireReply[] | null> {
    if (!languageEnabled) {
      if (!context.active) {
        throw new InvalidInput('Сначала отправьте shift_start');
      }
      if (context.commandIds.has(eventId)) {
        return null;
      }
      if (context.commandIds.size >= 4096) {
        throw new InvalidInput('Лимит текстовых команд за смену исчерпан');
      }
      const replies = driverUtterance(context, body, ts);
      context.commandIds.add(eventId);
      return replies;
    }
    if (utteranceIds.has(eventId)) {
      return null;
    }
    const text = commandText(body.text);
    // Ответ на вопрос о подтверждении разбирается раньше обычных команд.
    const confirmed = await answerConfirmation(context, actor, text, ts);
    const legacy =
      confirmed === null && context.active
        ? tryDriverUtterance(context, text, ts)
        : null;
    const replies =
      confirmed ??
      legacy ??
      (await handleLanguage(context, actor, body, ts, disconnected.signal));
    if (disconnected.signal.aborted) {
      return null;
    }
    if (utteranceIds.size >= 4096) {
      // Вытесняем самый старый идентификатор, как в controlResults.
      utteranceIds.delete(utteranceIds.values().next().value!);
    }
    utteranceIds.add(eventId);
    return replies;
  }
  const controlResults = new Map<string, WireReply>();
  let lastBuddeeOrdersRequest: Record<string, unknown> | undefined;
  async function refillBuddeeOrders(ts: string) {
    if (!lastBuddeeOrdersRequest) return;
    const payload = await readBuddeeOrders(actor, lastBuddeeOrdersRequest);
    send(ws, {type: 'buddee_orders', ts, payload});
  }

  startSession(ws, undefined, async (raw: RawData, binary: boolean) => {
    let eventId: string | undefined;
    try {
      if (binary) {
        if (!speechEnabled) {
          if (!audioErrorSent) {
            send(ws, audioUnsupported());
          }
          audioErrorSent = true;
          return;
        }
        try {
          if (actor?.role !== 'driver') {
            throw new AudioError('audio_invalid', 'Требуется аккаунт устройства');
          }
          if (!Buffer.isBuffer(raw)) {
            throw new AudioError('audio_invalid', 'Ожидается бинарный кадр');
          }
          audio.push(raw);
        } catch (error) {
          // Один сбой записи даёт одну ошибку, а не ошибку на каждый кадр.
          if (!audioErrorSent) {
            send(ws, audioErrorReply(error));
          }
          audioErrorSent = true;
        }
        return;
      }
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
      if (data.type === 'replay_subscribe') {
        if (disconnected.signal.aborted) return;
        if (actor?.role !== 'driver' || actor.historical) {
          throw new InvalidInput('Требуется аккаунт устройства');
        }
        unsubscribeReplay?.();
        unsubscribeReplay = subscribeReplay(actor.id, snapshot => {
          send(ws, {type: 'replay_state', payload: {snapshot}});
        });
        return;
      }
      if (data.type === 'replay_start' || data.type === 'replay_feed' ||
          data.type === 'replay_end') {
        if (disconnected.signal.aborted) return;
        const payload = await replay.handle(actor, data.type, ts, record(data.payload));
        send(ws, {type: data.type, reply_to_event_id: eventId, ts, payload});
        return;
      }
      if (data.type === 'buddee_accept' || data.type === 'buddee_hide' ||
          data.type === 'buddee_hide_many') {
        const command = record(data.payload);
        const payload = data.type === 'buddee_accept'
          ? await acceptBuddeeOffer(actor, command, eventId)
          : data.type === 'buddee_hide'
            ? await hideBuddeeOffer(actor, command)
            : await hideBuddeeOffers(actor, command);
        send(ws, {type: data.type, reply_to_event_id: eventId, ts, payload});
        if (data.type !== 'buddee_accept' && payload.status === 'ok') {
          await refillBuddeeOrders(ts);
        }
        return;
      }
      if (data.type === 'buddee_orders') {
        const command = record(data.payload);
        const payload = await readBuddeeOrders(actor, command);
        if (payload.status === 'ok') lastBuddeeOrdersRequest = command;
        send(ws, {type: 'buddee_orders', reply_to_event_id: eventId, ts, payload});
        return;
      }
      if (audioCommands.has(data.type)) {
        if (!speechEnabled) {
          if (data.type === 'audio_start' || !audioErrorSent) {
            send(ws, {...audioUnsupported(), reply_to_event_id: eventId, ts});
          }
          audioErrorSent = data.type === 'audio_start';
          return;
        }
        if (actor?.role !== 'driver') {
          throw new InvalidInput('Требуется аккаунт устройства');
        }
        if (data.type === 'audio_cancel') {
          audio.cancel();
          return;
        }
        const body = audioPayload(data.payload);
        if (data.type === 'audio_start') {
          if (
            (body.codec !== undefined && body.codec !== 'opus') ||
            (body.sample_rate !== undefined && body.sample_rate !== 16000)
          ) {
            throw new AudioError(
              'audio_invalid',
              'Поддерживается только Opus, 16 кГц, моно',
            );
          }
          audioErrorSent = false;
          const limits = audio.start(
            typeof body.time_zone === 'string' ? body.time_zone : undefined,
          );
          send(ws, {
            type: 'audio_started',
            reply_to_event_id: eventId,
            ts,
            payload: limits,
          });
          return;
        }
        // audio_end
        if (utteranceSeen(eventId)) {
          return;
        }
        const recording = audio.finish(body.last_seq);
        const recognized = await recognize(recording, disconnected.signal);
        if (disconnected.signal.aborted) {
          return;
        }
        send(ws, {
          type: 'transcript',
          reply_to_event_id: eventId,
          ts,
          payload: recognized,
        });
        const replies = await utteranceReplies(
          eventId,
          {text: recognized.text, time_zone: recording.timeZone},
          ts,
        );
        for (const reply of replies ?? []) {
          send(ws, {...reply, reply_to_event_id: eventId, ts});
        }
        return;
      }
      if (data.type === 'llm_tools_list' || data.type === 'llm_tool_call') {
        const payload =
          data.type === 'llm_tool_call' ? record(data.payload) : undefined;
        const mutation = isControlMutation(payload?.name);
        const cached = mutation ? controlResults.get(eventId) : undefined;
        const replies = cached
          ? [cached]
          : payload
            ? await callLlmTool(context, actor, payload, ts)
            : listLlmTools();
        const first = replies[0];
        if (
          mutation &&
          !cached &&
          first &&
          'status' in first.payload &&
          first.payload.status === 'ok'
        ) {
          if (controlResults.size >= 4096) {
            controlResults.delete(controlResults.keys().next().value!);
          }
          controlResults.set(eventId, first);
        }
        for (const reply of replies) {
          send(ws, {...reply, reply_to_event_id: eventId, ts});
        }
        return;
      }
      if (data.type === 'driver_utterance') {
        const replies = await utteranceReplies(eventId, record(data.payload), ts);
        for (const reply of replies ?? []) {
          send(ws, {...reply, reply_to_event_id: eventId, ts});
        }
        return;
      }
      const handler = handlers.get(data.type);
      if (!handler) {
        throw new InvalidInput('Неизвестный тип команды');
      }
      if (!context.active && data.type !== 'shift_start') {
        throw new InvalidInput('Сначала отправьте shift_start');
      }
      const replies = await handler(context, record(data.payload), ts);
      for (const reply of replies) {
        send(ws, {...reply, reply_to_event_id: eventId, ts});
      }
    } catch (error) {
      if (error instanceof AudioError) {
        send(ws, {
          ...audioErrorReply(error),
          reply_to_event_id: eventId,
        });
        return;
      }
      const invalid =
        error instanceof InvalidInput ||
        error instanceof InvalidPricingInput ||
        error instanceof SyntaxError;
      if (!invalid) {
        console.error('Drivee assistant request failed:', error);
      }
      send(ws, {
        type: 'error',
        reply_to_event_id: eventId,
        payload: {
          code: invalid ? 'invalid_message' : 'internal_error',
          message:
            error instanceof InvalidInput ||
            error instanceof InvalidPricingInput
              ? error.message
              : error instanceof SyntaxError
                ? 'Некорректный JSON'
                : 'Ошибка обработки команды',
        },
      });
    }
  });
}
