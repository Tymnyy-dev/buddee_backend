import type { AssistantContext } from '../context.js'
import { integer } from '../input.js'

export function notificationExpired(context: AssistantContext, payload: Record<string, unknown>) {
  const orderId = integer(payload.order_id, 'order_id', 1)
  if (context.notification?.order.order_id === orderId) context.notification = null
  return []
}
