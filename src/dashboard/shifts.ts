import type {listShiftEvents} from '../shifts.js';
import {date, driverLabel} from './format.js';

type ShiftRow = Awaited<ReturnType<typeof listShiftEvents>>[number];

/** A shift event with its timestamp serialized for the browser. */
export type ShiftEvent = Omit<ShiftRow, 'occurredAt'> & {occurredAt: string};

/** Dashboard section that contains driver shift events. */
export const shifts = document.querySelector<HTMLElement>('#shifts')!;
const shiftsEmpty = document.querySelector<HTMLElement>('#shifts-empty')!;
const shiftList = document.querySelector<HTMLElement>('#shift-events')!;
const shiftTemplate =
  document.querySelector<HTMLTemplateElement>('#shift-event')!;

/** Replaces the shift timeline with the latest snapshot. */
export function renderShifts(events: ShiftEvent[]) {
  const rows = document.createDocumentFragment();
  for (const event of events) {
    const row = shiftTemplate.content.cloneNode(true) as DocumentFragment;
    row.querySelector('[data-shift="driver"]')!.textContent = driverLabel(
      event.driverId,
    );
    const kind = row.querySelector<HTMLElement>('[data-shift="kind"]')!;
    kind.textContent =
      event.kind === 'started' ? 'Начал смену' : 'Закончил смену';
    kind.dataset.kind = event.kind;
    const time = row.querySelector('time')!;
    time.dateTime = event.occurredAt;
    time.textContent = date.format(new Date(event.occurredAt));
    rows.append(row);
  }
  shiftsEmpty.hidden = events.length > 0;
  shiftList.hidden = events.length === 0;
  shiftList.replaceChildren(rows);
}

/** Clears the rendered shift timeline. */
export function resetShifts() {
  shiftList.replaceChildren();
}
