import { defaultFilters } from '../context.js'
import type { AssistantContext, WireReply } from '../context.js'
import { integer, InvalidInput } from '../input.js'

const rubleLimit = 2147483647

export function driverUtterance(context: AssistantContext, payload: Record<string, unknown>, ts: string) {
  if (typeof payload.text !== 'string' || !payload.text.trim() || payload.text.length > 500) {
    throw new InvalidInput('Ожидается текст команды до 500 символов')
  }
  const normalized = payload.text.trim().toLowerCase().replace(/ё/g, 'е')
  const target = /\s+заказ\s+(\d+)$/.exec(normalized)
  const text = target ? normalized.slice(0, target.index) : normalized
  const bid = /^(?:ставь|ставка|предложи)\s+(\d+)(?:\s*(?:₽|р\.?|руб\.?|рублей))?$/.exec(text)
  const accept = /^(?:бери|беру|принимай|принять|давай|да)$/.test(text)
  const skip = /^(?:пропусти|пропуск|скип|не надо|нет)$/.test(text)
  if (bid || accept || skip) {
    const notification = context.activeNotification(ts)
    const available = new Map(context.feed)
    // Уведомление может содержать цену, отличную от цены в ленте.
    if (notification) available.set(notification.order_id, notification)
    for (const orderId of context.decisions) available.delete(orderId)

    const relevant = new Set([notification?.order_id, context.lastRecommended]
      .filter((id): id is number => id != null && available.has(id)))
    const contextualId = relevant.size === 1 ? relevant.values().next().value :
      relevant.size === 0 && available.size === 1 ? available.keys().next().value : undefined
    const orderId = target ? integer(Number(target[1]), 'order_id', 1) : contextualId
    const order = orderId === undefined ? undefined : available.get(orderId)
    if (!order) return [context.message(target ? 'Этот заказ недоступен' :
      'Уточните номер заказа, например «ставь 400 заказ 101»')]

    const decision = bid ? 'bid' : skip ? 'skip' : 'accept'
    const price = bid ? integer(Number(bid[1]), 'bid', 1, rubleLimit) : skip ? null : order.passenger_price
    context.decisions.add(order.order_id)
    if (context.notification?.order.order_id === order.order_id) context.notification = null
    const replies: WireReply[] = [{
      type: 'state_sync', payload: { driver_decision: { order_id: order.order_id, decision, bid: price } }
    }]
    if (skip) replies.push(context.skipped([{ order_id: order.order_id, reason: 'Пропущено водителем' }]))
    const message = bid ? `Ставлю ${price} рублей` : skip ? 'Пропускаю заказ' : 'Беру заказ'
    replies.push(context.message(message, order.order_id, price))
    return replies
  }

  const minPrice = /^(?:от|минимум)\s+(\d+)(?:\s*(?:₽|р\.?|руб\.?|рублей))?$/.exec(text)
  const maxPickup = /^(?:до|дальше)\s+(\d+(?:[.,]\d+)?)\s*(км|м)?$/.exec(text)
  if (minPrice) {
    context.filters = { ...context.filters, min_price: integer(Number(minPrice[1]), 'min_price', 0, rubleLimit) }
  } else if (maxPickup) {
    const distance = Number(maxPickup[1]!.replace(',', '.'))
    const meters = Math.round(distance * (maxPickup[2] === 'м' ? 1 : 1000))
    context.filters = { ...context.filters, max_pickup_m: integer(meters, 'max_pickup_m', 0, rubleLimit) }
  } else if (/^(?:сброс|сбрось|покажи все|очисти)(?: фильтры)?$/.test(text)) {
    context.filters = defaultFilters()
  } else {
    return [context.message('Команда не распознана. Например, скажите «ставь 400» или «до 2 км»')]
  }
  return [
    { type: 'state_sync', payload: { filters: context.filters } },
    context.message('Фильтры обновлены')
  ]
}
