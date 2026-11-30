const login = document.querySelector('#login')
const tokenInput = document.querySelector('#token')
const connectButton = login.querySelector('button')
const exit = document.querySelector('#exit')
const feed = document.querySelector('#feed')
const filter = document.querySelector('#filter')
const connection = document.querySelector('#connection')
const count = document.querySelector('#count')
const clearButton = document.querySelector('#clear')
const clearResult = document.querySelector('#clear-result')
const empty = document.querySelector('#empty')
const orderList = document.querySelector('#orders')
const template = document.querySelector('#order')
const bidTemplate = document.querySelector('#bid')
const shifts = document.querySelector('#shifts')
const shiftsEmpty = document.querySelector('#shifts-empty')
const shiftList = document.querySelector('#shift-events')
const shiftTemplate = document.querySelector('#shift-event')

const statusLabels = {
  open: 'Открыт',
  assigned: 'Назначен',
  completed: 'Завершён',
  cancelled: 'Отменён'
}
const money = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', maximumFractionDigits: 0
})
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })
const replayDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
let session
let orders = []

function driverLabel(id) {
  const historicalId = /^replay-driver-(\d+)$/.exec(id)?.[1]
  return historicalId ? `№ ${historicalId}` : id
}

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

function setConnection(state, message) {
  connection.dataset.state = state
  connection.textContent = message
}

function renderShifts(events) {
  const rows = document.createDocumentFragment()
  for (const event of events) {
    const row = shiftTemplate.content.cloneNode(true)
    row.querySelector('[data-shift="driver"]').textContent = driverLabel(event.driverId)
    const kind = row.querySelector('[data-shift="kind"]')
    kind.textContent = event.kind === 'started' ? 'Начал смену' : 'Закончил смену'
    kind.dataset.kind = event.kind
    const time = row.querySelector('time')
    time.dateTime = event.occurredAt
    time.textContent = date.format(new Date(event.occurredAt))
    rows.append(row)
  }
  shiftsEmpty.hidden = events.length > 0
  shiftList.hidden = events.length === 0
  shiftList.replaceChildren(rows)
}

function render() {
  const visible = orders.filter(order => !filter.value || order.status === filter.value)
  count.textContent = `Показано: ${visible.length}`
  empty.hidden = visible.length > 0
  empty.textContent = filter.value ? 'Нет заказов с этим статусом.' : 'Доступных заказов пока нет.'

  const rows = document.createDocumentFragment()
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
    const details = row.querySelector('details')
    details.dataset.id = order.id
    details.hidden = order.responses.length === 0
    details.open = expanded.has(order.id)
    field('bids-title').textContent = `Торги (${order.responses.length})`
    renderBids(order, field('bids'))
    rows.append(row)
  }
  orderList.replaceChildren(rows)
}

function disconnect(message = '') {
  if (session) {
    clearTimeout(session.retryTimer)
    clearTimeout(session.connectionTimer)
    clearTimeout(session.clearTimer)
    session.socket.close()
  }
  session = undefined
  orders = []
  orderList.replaceChildren()
  filter.value = ''
  feed.hidden = true
  shifts.hidden = true
  shiftList.replaceChildren()
  clearResult.hidden = true
  clearButton.disabled = false
  exit.hidden = true
  login.hidden = false
  tokenInput.value = ''
  connectButton.disabled = false
  setConnection(message ? 'error' : '', message)
  tokenInput.focus()
}

function showClearResult(message) {
  clearResult.textContent = message
  clearResult.hidden = false
}

function connect(current) {
  const url = new URL('/dashboard/ws', location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url)
  current.socket = socket
  current.connectionTimer = setTimeout(() => socket.close(), 8000)

  socket.addEventListener('open', () => {
    if (session === current) {
      socket.send(JSON.stringify({ type: 'dashboard.auth', token: current.token }))
    }
  })

  socket.addEventListener('message', event => {
    if (session !== current) return
    const message = JSON.parse(event.data)
    if (message.type === 'dashboard.snapshot') {
      clearTimeout(current.connectionTimer)
      current.retryDelay = 1000
      orders = message.orders
      render()
      renderShifts(message.shiftEvents)
      setConnection('live', 'Подключено')
      clearButton.disabled = current.clearTimer !== undefined
      if (feed.hidden) {
        login.hidden = true
        exit.hidden = false
        feed.hidden = false
        shifts.hidden = false
        tokenInput.value = ''
        exit.focus()
      }
    }
    if (current.clearTimer !== undefined &&
        (message.type === 'dashboard.cleared' || message.type === 'error')) {
      clearTimeout(current.clearTimer)
      current.clearTimer = undefined
      clearButton.disabled = false
      if (message.type === 'dashboard.cleared') {
        filter.value = ''
        render()
        showClearResult('История заказов очищена.')
      } else {
        showClearResult('Не удалось подтвердить очистку. Проверьте список заказов.')
      }
    }
  })

  socket.addEventListener('close', event => {
    if (session !== current) return
    clearTimeout(current.connectionTimer)
    if (current.clearTimer !== undefined) {
      clearTimeout(current.clearTimer)
      current.clearTimer = undefined
      showClearResult('Не удалось подтвердить очистку. Проверьте список после подключения.')
    }
    clearButton.disabled = true
    if (event.code === 4401) {
      disconnect('Токен недействителен. Проверьте его и попробуйте снова.')
      return
    }
    if (event.code === 4403) {
      disconnect('Доступ к панели не настроен. Задайте DASHBOARD_TOKEN на сервере.')
      return
    }
    if (feed.hidden) {
      disconnect('Не удалось подключиться к панели. Попробуйте снова.')
      return
    }
    setConnection('error', 'Связь прервана. Повторяем подключение…')
    current.retryTimer = setTimeout(() => connect(current), current.retryDelay)
    current.retryDelay = Math.min(current.retryDelay * 2, 10000)
  })
}

clearButton.addEventListener('click', () => {
  const current = session
  if (current?.socket.readyState !== WebSocket.OPEN || clearButton.disabled ||
      !window.confirm('Удалить все заказы и отклики? Восстановить их будет нельзя.')) return

  clearButton.disabled = true
  clearResult.hidden = true
  current.clearTimer = setTimeout(() => current.socket.close(), 8000)
  current.socket.send(JSON.stringify({ type: 'dashboard.clear' }))
})

login.addEventListener('submit', event => {
  event.preventDefault()
  const token = tokenInput.value.trim()
  if (!token || session) return
  session = { token, retryDelay: 1000 }
  connectButton.disabled = true
  setConnection('', 'Подключение…')
  connect(session)
})
filter.addEventListener('change', render)
exit.addEventListener('click', () => disconnect())
