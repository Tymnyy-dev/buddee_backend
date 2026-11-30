import { date, driverLabel } from './format.js'

export const shifts = document.querySelector('#shifts')
const shiftsEmpty = document.querySelector('#shifts-empty')
const shiftList = document.querySelector('#shift-events')
const shiftTemplate = document.querySelector('#shift-event')

export function renderShifts(events) {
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

export function resetShifts() {
  shiftList.replaceChildren()
}
