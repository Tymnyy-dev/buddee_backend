import type {AssistantContext} from '../context.js';
import {boolean, parseFilters} from '../input.js';

/** Updates the assistant's state from a driver status event. */
export function driverStateChanged(
  context: AssistantContext,
  payload: Record<string, unknown>,
) {
  const filters = parseFilters(payload.filters);
  const passenger = boolean(payload.passenger_in_car, 'passenger_in_car');
  context.filters = filters;
  context.passenger = passenger;
  return [];
}
