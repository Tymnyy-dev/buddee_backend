import { date, driverLabel, money, replayDate } from './format.js'
import { bindOrderAnalytics, replaceOrderAnalyticsRows } from './order-analytics.js'
import { pinPricingOrder } from './pricing.js'

const filter = document.querySelector('#filter')
const count = document.querySelector('#count')
const empty = document.querySelector('#empty')
const orderList = document.querySelector('#orders')
const template = document.querySelector('#order')
const bidTemplate = document.querySelector('#bid')

const statusLabels = {
  open: 'Открыт',
  assigned: 'Назначен',
  completed: 'Завершён',
  cancelled: 'Отменён'
}

let orders = []

function renderBids(order, list) {
  for (const bid of order.responses) {
    const row = bidTemplate.content.cloneNode(true)
    const field = name => row.querySelector(`[data-bid="${name}"]`)
    field('driver').textContent = driverLabel(bid.driverId)
    field('price').textContent = money.format(bid.price)
    field('decision').textContent = bid.driverId === order.driverId
      ? 'Выбран пассажиром'
      : bid.decision === 'accept' ? 'Цена пассажира' : 'Встречная цена'
    field('time').dateTime = bid.updatedAt
    field('time').textContent = (bid.replayed ? replayDate : date).format(new Date(bid.updatedAt))
    list.append(row)
  }
}

/** Обновляет ленту по текущему фильтру и сохраняет раскрытые торги при получении нового снимка. */
export function renderOrders() {
  const visible = orders.filter(order => !filter.value || order.status === filter.value)
  count.textContent = `Показано: ${visible.length}`
  empty.hidden = visible.length > 0
  empty.textContent = filter.value ? 'Нет заказов с этим статусом.' : 'Доступных заказов пока нет.'

  const rows = document.createDocumentFragment()
  const analyticsButtons = new Map()
  const expanded = new Set(Array.from(orderList.querySelectorAll('details[open]'), details => details.dataset.id))
  for (const order of visible) {
    const row = template.content.cloneNode(true)
    const field = name => row.querySelector(`[data-field="${name}"]`)
    field('pickup').textContent = order.pickup
    field('destination').textContent = order.destination
    field('offered').textContent = money.format(order.offeredPrice)
    field('final').textContent = order.finalPrice === null ? '—' : money.format(order.finalPrice)
    field('driver').textContent = order.driverId ? driverLabel(order.driverId) : '—'
    field('status').textContent = statusLabels[order.status] ?? order.status
    field('status').dataset.status = order.status
    field('date').dateTime = order.createdAt
    field('date').textContent = (order.replayed ? replayDate : date).format(new Date(order.createdAt))
    const analyticsButton = field('analytics')
    analyticsButtons.set(order.id, analyticsButton)
    bindOrderAnalytics(analyticsButton, order)
    const pricingButton = field('pricing')
    pricingButton.hidden = !order.replayed
    pricingButton.addEventListener('click', () => pinPricingOrder(order))
    const details = row.querySelector('details')
    details.dataset.id = order.id
    details.hidden = order.responses.length === 0
    details.open = expanded.has(order.id)
    field('bids-title').textContent = `Торги (${order.responses.length})`
    renderBids(order, field('bids'))
    rows.append(row)
  }
  replaceOrderAnalyticsRows(orderList, rows, analyticsButtons)
}

export function setOrders(nextOrders) {
  orders = nextOrders
  renderOrders()
}

export function latestReplayOrder() {
  return orders.find(order => order.replayed)
}

export function resetOrderFilter() {
  filter.value = ''
}

filter.addEventListener('change', renderOrders)
