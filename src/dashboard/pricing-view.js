import { clock, money } from './format.js'

const priceChart = document.querySelector('#pricing-prices')
const bidChart = document.querySelector('#pricing-bids')
const zoneStats = document.querySelector('#pricing-zone-stats')
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 })
const percent = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 1 })

function element(tag, value) {
  const node = document.createElement(tag)
  node.textContent = value
  return node
}

function metric(label, value, format, maximum) {
  const row = element('div', '')
  row.className = 'pricing-metric'
  const display = value == null ? '—' : format(value)
  row.append(element('span', label), element('strong', display))
  if (value != null && maximum > 0) {
    const bar = document.createElement('meter')
    bar.max = maximum
    bar.value = value
    bar.setAttribute('aria-label', `${label}: ${display}`)
    row.append(bar)
  }
  return row
}

function routeKey(route) {
  return JSON.stringify([route.from_zone, route.to_zone])
}

function fillSelect(select, entries, selected) {
  select.replaceChildren(...entries.map(([value, label]) => new Option(label, value)))
  select.disabled = entries.length === 0
  if (selected === null) {
    const placeholder = new Option(entries.length ? 'Выберите из списка' : 'Нет данных', '')
    placeholder.disabled = true
    select.prepend(placeholder)
  }
  select.value = selected ?? ''
}

/** Показывает цены и вероятности по маршруту и выделяет интервал заказа на графиках зоны. */
export function renderPricing({ routes, route, bids, zones, zoneSlots }, slot, pricingRoute, pricingZone) {
  fillSelect(pricingRoute, (routes ?? []).map(row => [
    routeKey(row), `${row.from_zone} → ${row.to_zone}`
  ]), route && routeKey(route))
  fillSelect(pricingZone, (zones ?? []).map(name => [name, name]), zoneSlots?.[0].zone ?? null)

  const prices = route ? [
    ['Средняя цена пассажира', route.avg_passenger_price],
    ['Медиана итоговой цены', route.median_final_price],
    ['Рекомендуемая цена', route.recommended_price],
    ['Премиальная цена', route.premium_price]
  ] : []
  const maximum = Math.max(0, ...prices.map(([, value]) => value ?? 0))
  priceChart.replaceChildren(...prices.map(([label, value]) => metric(label, value, money.format, maximum)))
  priceChart.append(element('p', route ? `Заказов: ${decimal.format(route.orders_count)}` : 'Для выбранного маршрута нет данных за этот час.'))

  bidChart.replaceChildren()
  if (bids?.length) {
    const groups = document.createDocumentFragment()
    for (const bid of bids) {
      const group = element('div', '')
      group.className = 'pricing-bid'
      group.append(
        element('strong', `×${decimal.format(bid.price_ratio)}–${decimal.format(bid.price_ratio + 0.1)} · ${bid.pickup_bucket}–${bid.pickup_bucket + 500} м`),
        metric('Принятие ставки', bid.win_probability, percent.format, 1),
        metric('Завершение поездки', bid.completion_probability, percent.format, 1),
        element('small', `Ставок: ${decimal.format(bid.bids_count)}`)
      )
      groups.append(group)
    }
    bidChart.append(groups)
  } else {
    bidChart.append(element('p', 'Нет данных по ставкам за этот час.'))
  }
  zoneStats.replaceChildren()
  if (!zoneSlots?.length) {
    zoneStats.append(element('p', 'Для выбранной зоны нет данных за этот час.'))
    return
  }
  for (const [label, field, format] of [
    ['Заказов на водителя', 'demand_index', decimal.format],
    ['Водителей в ленте, в среднем', 'drivers_count', decimal.format],
    ['Ожидание следующей принятой ставки', 'expected_wait_min', value => `${decimal.format(value)} мин`]
  ]) {
    const maximum = Math.max(0, ...zoneSlots.map(row => row[field] ?? 0))
    const group = element('div', '')
    group.className = 'pricing-zone-metric'
    group.append(element('strong', label))
    for (let offset = 0; offset < 4; offset++) {
      const index = Math.floor(slot / 4) * 4 + offset
      const row = zoneSlots.find(item => item.time_slot === index)
      const time = clock.format(index * 15 * 60000)
      const bar = metric(time, row?.[field], format, maximum)
      if (index === slot) bar.classList.add('pricing-current-slot')
      group.append(bar)
    }
    zoneStats.append(group)
  }
}
