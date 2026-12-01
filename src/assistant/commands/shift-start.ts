import {parseEconomics} from '../../pricing/recommendation-input.js';
import type {AssistantContext} from '../context.js';
import {boolean, integer, parseFilters} from '../input.js';

/** Initializes the assistant's state from the shift-start payload. */
export function shiftStart(
  context: AssistantContext,
  payload: Record<string, unknown>,
) {
  integer(payload.shift_id, 'shift_id', 1);
  integer(payload.driver_id, 'driver_id', 1);
  const filters = parseFilters(payload.filters);
  const passenger = boolean(payload.passenger_in_car, 'passenger_in_car');
  const economics = parseEconomics(payload.economics);
  const pendingTarget =
    context.active && context.economics === null
      ? context.targetHourlyIncome
      : null;
  context.reset();
  context.targetHourlyIncome =
    pendingTarget ?? economics?.targetHourlyIncome ?? null;
  context.economics =
    economics && pendingTarget !== null
      ? {...economics, targetHourlyIncome: pendingTarget}
      : economics;
  context.active = true;
  context.filters = filters;
  context.passenger = passenger;
  return [];
}
