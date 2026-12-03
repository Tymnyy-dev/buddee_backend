import {replayDriverId} from '../domain/request.js';
import type {Actor} from '../domain/request.js';
import {InvalidInput} from './input.js';

/** Longest driver ID accepted from a service connection. */
export const maxDriverIdLength = 80;

/** Validates the `driver_id` field of a service message. */
export function parseDriverId(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.trim().length > maxDriverIdLength ||
    /[\x00-\x1f\x7f]/.test(value)
  ) {
    throw new InvalidInput(
      `Ожидается driver_id: строка до ${maxDriverIdLength} символов`,
    );
  }
  return value.trim();
}

/** Builds the actor a service connection acts as for the given driver. */
export function serviceActor(id: string): Actor {
  return {
    id,
    role: 'driver',
    ...(replayDriverId.test(id) ? {historical: true as const} : {}),
  };
}

/** Rejects a `driver_id` that disagrees with the connection's own driver. */
export function checkOwnDriverId(value: unknown, actor: Actor | undefined) {
  if (value === undefined || value === null) {
    return;
  }
  if (actor === undefined || value !== actor.id) {
    throw new InvalidInput('driver_id не совпадает с токеном водителя');
  }
}
