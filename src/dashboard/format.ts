/** Formats whole ruble amounts for the dashboard. */
export const money = new Intl.NumberFormat('ru-RU', {
  style: 'currency',
  currency: 'RUB',
  maximumFractionDigits: 0,
});
/** Formats timestamps in the browser time zone. */
export const date = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
});
/** Formats replay timestamps in UTC to preserve simulator time. */
export const replayDate = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});
/** Formats UTC times on the pricing charts. */
export const clock = new Intl.DateTimeFormat('ru-RU', {
  timeStyle: 'short',
  timeZone: 'UTC',
});

/** Displays the numeric identifier of a replay driver. */
export function driverLabel(id: string) {
  const historicalId = /^replay-driver-(\d+)$/.exec(id)?.[1];
  return historicalId ? `№ ${historicalId}` : id;
}
