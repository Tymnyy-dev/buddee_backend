import type { EconomicsSettings } from '../pricing/model.js'
import type { Filters, Order } from './input.js'

export type WireReply = { type: string; reply_to_event_id?: string; ts?: string; payload: object }

export const defaultFilters = (): Filters => ({ min_price: null, max_pickup_m: null, excluded_zones: [] })

export class AssistantContext {
  economics: EconomicsSettings | null = null
  active = false
  passenger = false
  filters = defaultFilters()
  feed = new Map<number, Order>()
  notification: { order: Order; expiresAt: number } | null = null
  lastRecommended: number | null = null
  decisions = new Set<number>()
  announced = new Set<number>()
  commandIds = new Set<string>()

  reset() {
    this.economics = null
    this.active = false
    this.passenger = false
    this.filters = defaultFilters()
    this.feed.clear()
    this.notification = null
    this.lastRecommended = null
    this.decisions.clear()
    this.announced.clear()
    this.commandIds.clear()
  }

  message(text: string, orderId: number | null = null, bid: number | null = null, action = 'info'): WireReply {
    return {
      type: 'assistant_message',
      payload: { action, order_id: orderId, bid, text, speak: !this.passenger, has_audio: false, audio_mime: null }
    }
  }

  skipped(items: { order_id: number; reason: string }[]): WireReply {
    return { type: 'orders_skipped', payload: { items } }
  }

  activeNotification(ts: string) {
    const now = Date.parse(ts.replace(' ', 'T') + 'Z')
    const notification = this.notification
    return notification && now < notification.expiresAt ? notification.order : null
  }
}
