import {AssistantContext} from '../assistant/context.js';
import {
  InvalidInput,
  parseOrder,
  record,
  timestamp,
} from '../assistant/input.js';
import {callLlmTool, listLlmTools} from '../assistant/llm-tools.js';
import {
  answerConfirmation,
  handleLanguage,
} from '../assistant/language/commands.js';
import {commandText} from '../assistant/commands/driver-utterance.js';
import {languageEnabled} from '../assistant/language/inference.js';
import {isControlMutation} from '../assistant/control.js';
import type {WireReply} from '../assistant/context.js';
import {replayDriverId} from '../domain/request.js';
import type {Actor} from '../domain/request.js';
import {
  parseEconomics,
  InvalidPricingInput,
} from '../pricing/recommendation-input.js';

/** Whether the dashboard exposes its assistant test session. */
export const dashboardLlmTestMode = process.env.DASHBOARD_LLM_TEST_MODE === '1';

/** Creates an assistant test session for a dashboard connection. */
export function dashboardLlmSession(signal: AbortSignal) {
  const languageReplies = new Map<
    string,
    {driver: string | null; frames: WireReply[]}
  >();
  let context = new AssistantContext();
  let selectedDriver: string | null = null;

  return async (message: Record<string, unknown>) => {
    const requestId =
      typeof message.requestId === 'string' && message.requestId.length <= 128
        ? message.requestId
        : null;
    const error = (code: string, text: string) => ({
      type: 'dashboard.llm.error',
      requestId,
      code,
      message: text,
    });
    const response = (frames: object[], active = context.active) => ({
      type: 'dashboard.llm.result',
      requestId,
      frames,
      active,
    });
    if (!dashboardLlmTestMode) {
      return error('disabled', 'Тестовый режим функций LLM выключен');
    }
    if (!requestId) {
      return error('invalid_request', 'Ожидается идентификатор запроса');
    }
    if (message.type === 'dashboard.llm.list') {
      return response(listLlmTools());
    }

    try {
      const driver = message.driver_id;
      if (
        driver !== null &&
        (typeof driver !== 'string' ||
          !driver.trim() ||
          driver.length > 80 ||
          /[\x00-\x1f]/.test(driver))
      ) {
        throw new InvalidInput('Введите ID водителя длиной до 80 символов');
      }
      const id = typeof driver === 'string' ? driver.trim() : null;
      if (
        message.type === 'dashboard.llm.ask' &&
        languageReplies.has(requestId)
      ) {
        const cached = languageReplies.get(requestId)!;
        if (cached.driver !== id) {
          return error(
            'invalid_request',
            'Идентификатор запроса уже использован для другого водителя',
          );
        }
        return response(cached.frames);
      }
      if (selectedDriver !== id) {
        context.reset();
        selectedDriver = id;
      }
      if (message.type === 'dashboard.llm.select') {
        return response([]);
      }
      if (message.type === 'dashboard.llm.context') {
        const input = record(message.context);
        const economics = parseEconomics(input.economics);
        if (input.economics != null && !economics) {
          throw new InvalidInput('Заполните все параметры экономики смены');
        }
        const order = input.order == null ? null : parseOrder(input.order);
        const next = new AssistantContext();
        next.active = true;
        next.economics = economics;
        next.targetHourlyIncome = economics?.targetHourlyIncome ?? null;
        if (order) {
          next.feed.set(order.order_id, order);
        }
        context = next;
        return response([]);
      }
      if (
        message.type === 'dashboard.llm.call' ||
        message.type === 'dashboard.llm.ask'
      ) {
        const actor: Actor | undefined =
          id === null
            ? undefined
            : {
                id,
                role: 'driver',
                ...(replayDriverId.test(id) ? {historical: true} : {}),
              };
        const ts = timestamp(message.ts);
        const body = record(message.payload);
        let frames: WireReply[];
        if (message.type === 'dashboard.llm.ask') {
          if (!languageEnabled) {
            return error('language_disabled', 'Распознавание фраз выключено');
          }
          if (languageReplies.size >= 4096) {
            return error(
              'limit_reached',
              'Лимит запросов за подключение исчерпан',
            );
          }
          frames =
            (await answerConfirmation(
              context,
              actor,
              commandText(body.text),
              ts,
            )) ?? (await handleLanguage(context, actor, body, ts, signal));
        } else {
          frames = await callLlmTool(context, actor, body, ts);
        }
        const correlated = frames.map((frame) => ({
          ...frame,
          ts,
          reply_to_event_id: requestId,
        }));
        const picked = frames.find(
          (frame) => frame.type === 'llm_selected_tool',
        )?.payload;
        const succeeded = frames[0]?.payload;
        if (
          message.type === 'dashboard.llm.ask' &&
          !signal.aborted &&
          picked &&
          'name' in picked &&
          isControlMutation(picked.name) &&
          succeeded &&
          'status' in succeeded &&
          succeeded.status === 'ok'
        ) {
          languageReplies.set(requestId, {driver: id, frames: correlated});
        }
        return response(correlated);
      }
      return error('unknown_action', 'Неизвестная команда панели LLM');
    } catch (cause) {
      if (
        cause instanceof InvalidInput ||
        cause instanceof InvalidPricingInput
      ) {
        return error('invalid_input', cause.message);
      }
      console.error(
        'Dashboard LLM request failed:',
        cause instanceof Error ? cause.message : 'Unknown error',
      );
      return error('internal_error', 'Ошибка выполнения запроса');
    }
  };
}
