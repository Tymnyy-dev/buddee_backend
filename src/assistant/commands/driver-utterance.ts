import {defaultFilters} from '../context.js';
import type {AssistantContext, WireReply} from '../context.js';
import {integer, InvalidInput} from '../input.js';
import {
  normalizePhrase,
  ORDER_ACCEPT,
  ORDER_SKIP,
} from '../language/confirmation.js';

const RUBLE_LIMIT = 2147483647;

/** Validates the text of a driver utterance. */
export function commandText(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    throw new InvalidInput('Ожидается текст команды до 500 символов');
  }
  return value.trim();
}

/** Handles a legacy text command and supplies a fallback reply. */
export function driverUtterance(
  context: AssistantContext,
  payload: Record<string, unknown>,
  ts: string,
) {
  return (
    tryDriverUtterance(context, commandText(payload.text), ts) ?? [
      context.message(
        'Команда не распознана. Например, скажите «ставь 400» или «до 2 км»',
      ),
    ]
  );
}

/** Returns a reply only when the legacy parser recognizes the command. */
export function tryDriverUtterance(
  context: AssistantContext,
  phrase: string,
  ts: string,
) {
  const normalized = phrase.toLowerCase().replace(/ё/g, 'е');
  const target = /\s+заказ\s+(\d+)$/.exec(normalized);
  const text = target ? normalized.slice(0, target.index) : normalized;
  const bid =
    /^(?:ставь|ставка|предложи)\s+(\d+)(?:\s*(?:₽|р\.?|руб\.?|рублей))?$/.exec(
      text,
    );
  const spoken = normalizePhrase(text);
  const accept = ORDER_ACCEPT.has(spoken);
  const skip = ORDER_SKIP.has(spoken);
  if (bid || accept || skip) {
    const orderId = target
      ? integer(Number(target[1]), 'order_id', 1)
      : undefined;
    const {order} = context.resolveOrder(ts, orderId);
    if (!order) {
      return [
        context.message(
          target
            ? 'Этот заказ недоступен'
            : 'Уточните номер заказа, например «ставь 400 заказ 101»',
        ),
      ];
    }

    const decision = bid ? 'bid' : skip ? 'skip' : 'accept';
    const price = bid
      ? integer(Number(bid[1]), 'bid', 1, RUBLE_LIMIT)
      : skip
        ? null
        : order.passenger_price;
    context.decisions.add(order.order_id);
    if (context.notification?.order.order_id === order.order_id) {
      context.notification = null;
    }
    const replies: WireReply[] = [
      {
        type: 'state_sync',
        payload: {
          driver_decision: {order_id: order.order_id, decision, bid: price},
        },
      },
    ];
    if (skip) {
      replies.push(
        context.skipped([
          {order_id: order.order_id, reason: 'Пропущено водителем'},
        ]),
      );
    }
    const message = bid
      ? `Ставлю ${price} рублей`
      : skip
        ? 'Пропускаю заказ'
        : 'Беру заказ';
    replies.push(context.message(message, order.order_id, price));
    return replies;
  }

  const minPrice =
    /^(?:от|минимум)\s+(\d+)(?:\s*(?:₽|р\.?|руб\.?|рублей))?$/.exec(text);
  const maxPickup = /^(?:до|дальше)\s+(\d+(?:[.,]\d+)?)\s*(км|м)?$/.exec(text);
  if (minPrice) {
    context.filters = {
      ...context.filters,
      min_price: integer(Number(minPrice[1]), 'min_price', 0, RUBLE_LIMIT),
    };
  } else if (maxPickup) {
    const distance = Number(maxPickup[1]!.replace(',', '.'));
    const meters = Math.round(distance * (maxPickup[2] === 'м' ? 1 : 1000));
    context.filters = {
      ...context.filters,
      max_pickup_m: integer(meters, 'max_pickup_m', 0, RUBLE_LIMIT),
    };
  } else if (/^(?:сброс|сбрось|покажи все|очисти)(?: фильтры)?$/.test(text)) {
    context.filters = defaultFilters();
  } else {
    return null;
  }
  return [
    {type: 'state_sync', payload: {filters: context.filters}},
    context.message('Фильтры обновлены'),
  ];
}
