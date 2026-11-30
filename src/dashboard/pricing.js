import { clock, replayDate } from './format.js'
import { renderPricing } from './pricing-view.js'

const pricing = document.querySelector('#pricing')
const pricingTime = document.querySelector('#pricing-time')
const pricingStatus = document.querySelector('#pricing-status')
const pricingData = document.querySelector('#pricing-data')
const pricingLive = document.querySelector('#pricing-live')
const pricingRefresh = document.querySelector('#pricing-refresh')
const pricingRoute = document.querySelector('#pricing-route')
const pricingZone = document.querySelector('#pricing-zone')

let pinnedOrder
let preferredRoute
let preferredZone
let pricingRequest
let pricingKey
let latestOrder
let token

/** Привязывает статистику к закреплённому заказу или к самому позднему заказу по времени симуляции. */
async function updatePricing(force = false) {
  const order = pinnedOrder ?? latestOrder
  const at = order?.createdAt
  pricingLive.hidden = !pinnedOrder
  pricingRefresh.hidden = !at
  if (!at) {
    resetPricingRequest()
    pricingTime.textContent = ''
    pricingStatus.textContent = 'Ожидаем заказ с исходным временем симулятора.'
    return
  }

  const time = new Date(at)
  const hourStart = new Date(time)
  hourStart.setUTCMinutes(0, 0, 0)
  const slotStart = new Date(time)
  slotStart.setUTCMinutes(Math.floor(time.getUTCMinutes() / 15) * 15, 0, 0)
  const day = [0, 6].includes(time.getUTCDay()) ? 'выходной' : 'будний день'
  const interval = (start, minutes) => `${clock.format(start)}–${clock.format(start.getTime() + minutes * 60000)}`
  pricingTime.textContent = `${replayDate.format(time)} · ${day} · маршрут ${interval(hourStart, 60)} · зона ${interval(slotStart, 15)}`

  const [from, to] = preferredRoute === undefined
    ? [order.pickup, order.destination]
    : JSON.parse(preferredRoute)
  const zone = preferredZone ?? order.pickup
  // Статистика привязана к типу дня и слоту. Заказы в том же слоте обновляют время без повторной загрузки.
  const key = JSON.stringify([day, clock.format(slotStart), from, to, zone])
  if (!force && pricingKey === key) return
  pricingKey = key
  // Старый запрос больше не нужен после смены среза или фильтра.
  pricingRequest?.abort()
  const request = new AbortController()
  pricingRequest = request
  pricingStatus.textContent = 'Загружаем статистику…'
  pricingData.hidden = true

  const query = new URLSearchParams({ at })
  for (const [name, value] of Object.entries({ from, to, zone })) {
    if (value.length <= 32 && !value.includes('\0')) query.set(name, value)
  }

  try {
    const response = await fetch(`/api/pricing?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: request.signal
    })
    if (response.status === 503) {
      if (pricingRequest !== request) return
      pricingStatus.textContent = 'Таблицы статистики ещё не созданы. Запустите пересчёт цен и обновите панель.'
      return
    }
    if (!response.ok) throw new Error('Pricing request failed')
    const stats = await response.json()
    if (pricingRequest !== request) return
    const slot = time.getUTCHours() * 4 + Math.floor(time.getUTCMinutes() / 15)
    renderPricing(stats, slot, pricingRoute, pricingZone)
    pricingStatus.textContent = ''
    pricingData.hidden = false
  } catch {
    if (pricingRequest !== request) return
    pricingStatus.textContent = 'Не удалось загрузить статистику.'
  }
}

function resetPricingRequest() {
  pricingRequest?.abort()
  pricingRequest = undefined
  pricingKey = undefined
  pricingData.hidden = true
}

pricingLive.addEventListener('click', () => {
  pinnedOrder = preferredRoute = preferredZone = undefined
  void updatePricing()
})
pricingRefresh.addEventListener('click', () => void updatePricing(true))
pricingRoute.addEventListener('change', () => {
  preferredRoute = pricingRoute.value
  void updatePricing()
})
pricingZone.addEventListener('change', () => {
  preferredZone = pricingZone.value
  void updatePricing()
})

export function pinPricingOrder(order) {
  pinnedOrder = order
  preferredRoute = preferredZone = undefined
  void updatePricing()
  pricing.scrollIntoView({ block: 'start' })
  pricingLive.focus({ preventScroll: true })
}

export function showPricing(order, sessionToken) {
  latestOrder = order
  token = sessionToken
  pricing.hidden = false
  void updatePricing()
}

export function resetPricingPin() {
  pinnedOrder = undefined
  void updatePricing()
}

export function hidePricing() {
  pricing.hidden = true
  pinnedOrder = preferredRoute = preferredZone = latestOrder = token = undefined
  resetPricingRequest()
}
