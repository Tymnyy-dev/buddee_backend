export const money = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', maximumFractionDigits: 0
})
export const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })
export const replayDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
export const clock = new Intl.DateTimeFormat('ru-RU', { timeStyle: 'short', timeZone: 'UTC' })

export function driverLabel(id) {
  const historicalId = /^replay-driver-(\d+)$/.exec(id)?.[1]
  return historicalId ? `№ ${historicalId}` : id
}
