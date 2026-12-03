import {InvalidPricingInput} from '../pricing/recommendation-input.js';
import type {Actor} from '../domain/request.js';
import type {RawData} from 'ws';
import {ReplayPublisher, subscribeReplay} from './replay-feed.js';
import {AssistantContext} from './context.js';
import type {WireReply} from './context.js';
import {callLlmTool, listLlmTools} from './llm-tools.js';
import {isControlMutation} from './control.js';
import {DriverNotSelected, InvalidInput, record} from './input.js';
import {replayRunning} from '../server/replay-broadcast.js';
import {
  answerReplayOffer,
  endReplayShift,
  requireSelectedReplayDriver,
  startReplayShift,
} from './replay-shift.js';
import {
  acceptBuddeeOffer,
  hideBuddeeOffer,
  hideBuddeeOffers,
  readBuddeeOrders,
} from './commands/buddee-orders.js';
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
/** Commands a historical driver may send only while the simulator selected them. */
const selectedDriverCommands = new Set([
  'driver_utterance', 'llm_tool_call', 'audio_end', 'buddee_accept',
  'buddee_hide', 'buddee_hide_many', 'replay_shift_start', 'replay_shift_end',
]);
const audioCommands = new Set(['audio_start', 'audio_end', 'audio_cancel']);

function audioPayload(value: unknown) {
  return value === undefined ? {} : record(value);
}

/** Builds the error frame for a failed command. */
export function failureReply(
  error: unknown,
  eventId: string | undefined,
): Record<string, unknown> {
  if (error instanceof AudioError) {
    return {...audioErrorReply(error), reply_to_event_id: eventId};
  }
  const invalid =
    error instanceof InvalidInput ||
    error instanceof InvalidPricingInput ||
    error instanceof SyntaxError;
  if (!invalid) {
    console.error('Drivee assistant request failed:', error);
  }
  return {
    type: 'error',
    reply_to_event_id: eventId,
    payload: {
      code: error instanceof DriverNotSelected
        ? 'driver_not_selected'
        : invalid ? 'invalid_message' : 'internal_error',
      message:
        error instanceof InvalidInput || error instanceof InvalidPricingInput
          ? error.message
          : error instanceof SyntaxError
            ? 'Некорректный JSON'
            : 'Ошибка обработки команды',
    },
  };
}

/** Sends a frame to the client of this driver. */
export type Emit = (message: Record<string, unknown>) => void;

/**
 * State and command handling for one driver: shift context, replay,
 * recordings and de-duplication of commands. A connection owns one session,
 * a service connection owns one per driver ID.
 */
export class DriverSession {
  private readonly context = new AssistantContext();
  private readonly replay = new ReplayPublisher();
  private readonly audio = new AudioSession();
  private readonly utteranceIds = new Set<string>();
  private readonly controlResults = new Map<string, WireReply>();
  private readonly abort = new AbortController();
  private unsubscribeReplay: (() => void) | undefined;
  private lastBuddeeOrdersRequest: Record<string, unknown> | undefined;
  private audioErrorSent = false;

  constructor(
    private readonly actor: Actor | undefined,
    private readonly emit: Emit,
  ) {}

  /** Releases subscriptions and cancels commands that are still running. */
  close() {
    this.abort.abort();
    this.unsubscribeReplay?.();
    this.replay.close();
    this.audio.dispose();
  }

  private get closed() {
    return this.abort.signal.aborted;
  }

  /** Handles one Opus frame of the current recording. */
  handleBinary(raw: RawData) {
    if (!speechEnabled) {
      if (!this.audioErrorSent) {
        this.emit(audioUnsupported());
      }
      this.audioErrorSent = true;
      return;
    }
    try {
      if (this.actor?.role !== 'driver') {
        throw new AudioError('audio_invalid', 'Требуется аккаунт устройства');
      }
      if (!Buffer.isBuffer(raw)) {
        throw new AudioError('audio_invalid', 'Ожидается бинарный кадр');
      }
      this.audio.push(raw);
    } catch (error) {
      // Один сбой записи даёт одну ошибку, а не ошибку на каждый кадр.
      if (!this.audioErrorSent) {
        this.emit(audioErrorReply(error));
      }
      this.audioErrorSent = true;
    }
  }

  private sendReplies(replies: WireReply[], eventId: string, ts: string) {
    for (const reply of replies) {
      this.emit({...reply, reply_to_event_id: eventId, ts});
    }
  }

  /** Не отвечать на повтор команды, которая уже обработана. */
  private utteranceSeen(eventId: string) {
    return languageEnabled
      ? this.utteranceIds.has(eventId)
      : this.context.commandIds.has(eventId);
  }

  /**
   * Общий путь текстовой и голосовой команды водителя. Возвращает `null`,
   * если ответа не будет: повтор события или закрытое соединение.
   */
  private async utteranceReplies(
    eventId: string,
    body: Record<string, unknown>,
    ts: string,
  ): Promise<WireReply[] | null> {
    const {context, actor} = this;
    if (!languageEnabled) {
      if (!context.active) {
        if (actor?.historical) {
          // До начала смены водитель может говорить с помощником.
          return [context.message(
            'Смена ещё не начата. Нажмите «Начать смену», чтобы работать с лентой заказов.',
          )];
        }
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
    if (this.utteranceIds.has(eventId)) {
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
      (await handleLanguage(context, actor, body, ts, this.abort.signal));
    if (this.closed) {
      return null;
    }
    if (this.utteranceIds.size >= 4096) {
      // Вытесняем самый старый идентификатор, как в controlResults.
      this.utteranceIds.delete(this.utteranceIds.values().next().value!);
    }
    this.utteranceIds.add(eventId);
    return replies;
  }

  private async refillBuddeeOrders(ts: string) {
    if (!this.lastBuddeeOrdersRequest) return;
    const payload = await readBuddeeOrders(
      this.actor,
      this.lastBuddeeOrdersRequest,
    );
    this.emit({type: 'buddee_orders', ts, payload});
  }

  /** Handles an audio command; the caller checked that it is one. */
  private async handleAudio(
    type: string,
    data: Record<string, unknown>,
    eventId: string,
    ts: string,
  ) {
    if (!speechEnabled) {
      if (type === 'audio_start' || !this.audioErrorSent) {
        this.emit({...audioUnsupported(), reply_to_event_id: eventId, ts});
      }
      this.audioErrorSent = type === 'audio_start';
      return;
    }
    if (this.actor?.role !== 'driver') {
      throw new InvalidInput('Требуется аккаунт устройства');
    }
    if (type === 'audio_cancel') {
      this.audio.cancel();
      return;
    }
    const body = audioPayload(data.payload);
    if (type === 'audio_start') {
      if (
        (body.codec !== undefined && body.codec !== 'opus') ||
        (body.sample_rate !== undefined && body.sample_rate !== 16000)
      ) {
        throw new AudioError(
          'audio_invalid',
          'Поддерживается только Opus, 16 кГц, моно',
        );
      }
      this.audioErrorSent = false;
      const limits = this.audio.start(
        typeof body.time_zone === 'string' ? body.time_zone : undefined,
      );
      this.emit({
        type: 'audio_started',
        reply_to_event_id: eventId,
        ts,
        payload: limits,
      });
      return;
    }
    // audio_end
    if (this.utteranceSeen(eventId)) {
      return;
    }
    const recording = this.audio.finish(body.last_seq);
    const recognized = await recognize(recording, this.abort.signal);
    if (this.closed) {
      return;
    }
    this.emit({
      type: 'transcript',
      reply_to_event_id: eventId,
      ts,
      payload: recognized,
    });
    const replies = await this.utteranceReplies(
      eventId,
      {text: recognized.text, time_zone: recording.timeZone},
      ts,
    );
    this.sendReplies(replies ?? [], eventId, ts);
  }

  /** Handles a validated text command and reports its failure to the client. */
  async handle(data: Record<string, unknown>, eventId: string, ts: string) {
    try {
      await this.dispatch(data, eventId, ts);
    } catch (error) {
      this.emit(failureReply(error, eventId));
    }
  }

  private async dispatch(
    data: Record<string, unknown>,
    eventId: string,
    ts: string,
  ) {
    const {actor, context} = this;
    const type = data.type as string;
    if (actor?.historical) {
      if (selectedDriverCommands.has(type)) requireSelectedReplayDriver(actor);
      // Смена идёт, пока симулятор проигрывает её, а не пока открыто соединение.
      const running = replayRunning(actor.id);
      if (running && !context.active) context.active = true;
      if (!running && context.active) context.reset();
    }
    if (type === 'replay_shift_start' || type === 'replay_shift_end') {
      if (!actor?.historical) {
        throw new InvalidInput('Доступно только историческим водителям');
      }
      const payload = data.payload === undefined ? {} : record(data.payload);
      const status = type === 'replay_shift_start'
        ? await startReplayShift(actor, payload.selection_id)
        : await endReplayShift(actor);
      const active = status === 'ok' && type === 'replay_shift_start';
      if (status === 'ok') {
        context.reset();
        context.active = active;
      }
      this.emit({
        type, reply_to_event_id: eventId, ts,
        payload: {status, shift_active: active},
      });
      return;
    }
    if (type === 'replay_subscribe') {
      if (this.closed) return;
      if (actor?.role !== 'driver' || actor.historical) {
        throw new InvalidInput('Требуется аккаунт устройства');
      }
      this.unsubscribeReplay?.();
      this.unsubscribeReplay = subscribeReplay(actor.id, (snapshot) => {
        this.emit({type: 'replay_state', payload: {snapshot}});
      });
      return;
    }
    if (type === 'replay_start' || type === 'replay_feed' ||
        type === 'replay_end') {
      if (this.closed) return;
      const payload = await this.replay.handle(
        actor,
        type,
        ts,
        record(data.payload),
      );
      this.emit({type, reply_to_event_id: eventId, ts, payload});
      return;
    }
    if (type === 'buddee_accept' || type === 'buddee_hide' ||
        type === 'buddee_hide_many') {
      const command = record(data.payload);
      if (actor?.historical) {
        const decision = type === 'buddee_accept' ? 'accept' : 'decline';
        const payload = type === 'buddee_hide_many'
          ? {status: 'unauthorized'}
          : answerReplayOffer(actor, decision, command);
        this.emit({type, reply_to_event_id: eventId, ts, payload});
        return;
      }
      const payload = type === 'buddee_accept'
        ? await acceptBuddeeOffer(actor, command, eventId)
        : type === 'buddee_hide'
          ? await hideBuddeeOffer(actor, command)
          : await hideBuddeeOffers(actor, command);
      this.emit({type, reply_to_event_id: eventId, ts, payload});
      if (type !== 'buddee_accept' && payload.status === 'ok') {
        await this.refillBuddeeOrders(ts);
      }
      return;
    }
    if (type === 'buddee_orders') {
      const command = record(data.payload);
      const payload = await readBuddeeOrders(actor, command);
      if (payload.status === 'ok') this.lastBuddeeOrdersRequest = command;
      this.emit({type: 'buddee_orders', reply_to_event_id: eventId, ts, payload});
      return;
    }
    if (audioCommands.has(type)) {
      await this.handleAudio(type, data, eventId, ts);
      return;
    }
    if (type === 'llm_tools_list' || type === 'llm_tool_call') {
      const payload =
        type === 'llm_tool_call' ? record(data.payload) : undefined;
      const mutation = isControlMutation(payload?.name);
      const cached = mutation ? this.controlResults.get(eventId) : undefined;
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
        if (this.controlResults.size >= 4096) {
          this.controlResults.delete(this.controlResults.keys().next().value!);
        }
        this.controlResults.set(eventId, first);
      }
      this.sendReplies(replies, eventId, ts);
      return;
    }
    if (type === 'driver_utterance') {
      const replies = await this.utteranceReplies(
        eventId,
        record(data.payload),
        ts,
      );
      this.sendReplies(replies ?? [], eventId, ts);
      return;
    }
    const handler = handlers.get(type);
    if (!handler) {
      throw new InvalidInput('Неизвестный тип команды');
    }
    if (!context.active && type !== 'shift_start') {
      throw new InvalidInput('Сначала отправьте shift_start');
    }
    this.sendReplies(
      await handler(context, record(data.payload), ts),
      eventId,
      ts,
    );
  }
}
