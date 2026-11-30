import { date, driverLabel, money, replayDate } from './format.js'
import { bindOrderAnalytics, replaceOrderAnalyticsRows } from './order-analytics.js'
import { pinPricingOrder } from './pricing.js'

const filter = document.querySelector('#filter')
const count = document.querySelector('#count')
const empty = document.querySelector('#empty')
const orderList = document.querySelector('#orders')
const pagination = document.querySelector('#orders-pagination')
const pageLabel = document.querySelector('#orders-page')
const previous = document.querySelector('#orders-prev')
const next = document.querySelector('#orders-next')
const template = document.querySelector('#order')
const bidTemplate = document.querySelector('#bid')

const statusLabels = {
  open: 'Открыт',
  assigned: 'Назначен',
  completed: 'Завершён',
  cancelled: 'Отменён'
}

const pageSize = 25
let orders = []
let page = 1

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
  const status = filter.value
  const filtered = status ? orders.filter(order => order.status === status) : orders
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize))
  page = Math.min(page, pageCount)
  const start = (page - 1) * pageSize
  const visible = filtered.slice(start, start + pageSize)
  count.textContent = visible.length ? `${start + 1}–${start + visible.length} из ${filtered.length}` : '0 заказов'
  pagination.hidden = pageCount === 1
  const label = `Страница ${page} из ${pageCount}`
  if (pageLabel.textContent !== label) pageLabel.textContent = label
  previous.disabled = page === 1
  next.disabled = page === pageCount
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
  page = 1
}

filter.addEventListener('change', () => {
  page = 1
  renderOrders()
})

previous.addEventListener('click', () => {
  page -= 1
  renderOrders()
})

next.addEventListener('click', () => {
  page += 1
  renderOrders()
})
