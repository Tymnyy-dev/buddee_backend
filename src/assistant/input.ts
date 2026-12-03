import {isRecord} from '../server/auth.js';

/** Driver preferences used to screen the assistant's order feed. */
export interface Filters {
  min_price: number | null;
  max_pickup_m: number | null;
  excluded_zones: number[];
}

/** Order payload accepted by the Drivee assistant. */
export interface Order {
  order_id: number;
  pickup_m: number;
  to_zone: number | null;
  trip_distance_m: number | null;
  trip_duration_s: number | null;
  passenger_price: number | null;
  pickup_duration_s: number | null;
  created_ts: string | null;
}

/** Parses an assistant timestamp such as `2025-12-19 23:30:00` as UTC. */
export function parseTs(ts: string) {
  return Date.parse(ts.replace(' ', 'T') + 'Z');
}

/** Validation failure for a Drivee assistant command. */
export class InvalidInput extends Error {}

/** A historical driver acted while the simulator had selected another one. */
export class DriverNotSelected extends InvalidInput {}

/** Validates an assistant payload as a keyed object. */
export function record(input: unknown) {
  if (!isRecord(input)) {
    throw new InvalidInput('Ожидается объект');
  }
  return input;
}

/** Reads a safe integer within inclusive bounds from an assistant payload. */
export function integer(
  input: unknown,
  field: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof input !== 'number' ||
    !Number.isSafeInteger(input) ||
    input < min ||
    input > max
  ) {
    throw new InvalidInput(`Некорректное поле ${field}`);
  }
  return input;
}

/** Reads an optional numeric field, preserving null. */
export function nullable(
  input: unknown,
  field: string,
  max = Number.MAX_SAFE_INTEGER,
) {
  return input === null ? null : integer(input, field, 0, max);
}

/** Validates a boolean field in an assistant payload. */
export function boolean(input: unknown, field: string) {
  if (typeof input !== 'boolean') {
    throw new InvalidInput(`Некорректное поле ${field}`);
  }
  return input;
}

/** Validates filtering preferences from a Drivee payload. */
export function parseFilters(input: unknown): Filters {
  const data = record(input);
  if (!Array.isArray(data.excluded_zones) || data.excluded_zones.length > 100) {
    throw new InvalidInput('Некорректный список исключённых зон');
  }
  return {
    min_price: nullable(data.min_price, 'min_price', 2147483647),
    max_pickup_m: nullable(data.max_pickup_m, 'max_pickup_m', 2147483647),
    excluded_zones: data.excluded_zones.map((zone) =>
      integer(zone, 'excluded_zones'),
    ),
  };
}

/** Validates a Drivee order before it enters the feed. */
export function parseOrder(input: unknown): Order {
  const order = record(input);
  return {
    order_id: integer(order.order_id, 'order_id', 1),
    pickup_m: integer(order.pickup_m, 'pickup_m', 0, 2147483647),
    to_zone: nullable(order.to_zone, 'to_zone'),
    trip_distance_m: nullable(
      order.trip_distance_m,
      'trip_distance_m',
      2147483647,
    ),
    trip_duration_s: nullable(
      order.trip_duration_s,
      'trip_duration_s',
      2147483647,
    ),
    passenger_price: nullable(
      order.passenger_price,
      'passenger_price',
      2147483647,
    ),
    pickup_duration_s: nullable(
      order.pickup_duration_s ?? null,
      'pickup_duration_s',
      172800,
    ),
    created_ts: order.created_ts == null ? null : timestamp(order.created_ts),
  };
}

/** Validates the timestamp of a Drivee event. */
export function timestamp(input: unknown) {
  if (
    typeof input === 'string' &&
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(input)
  ) {
    const iso = input.replace(' ', 'T');
    const date = new Date(iso + 'Z');
    if (
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 19) === iso
    ) {
      return input;
    }
  }
  throw new InvalidInput('Некорректное виртуальное время');
}
