import {config} from './config.js';
import type {EconomicsSettings, Order} from './model.js';

/** Validation failure for a pricing request. */
export class InvalidPricingInput extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new InvalidPricingInput('Expected a JSON object');
}

function number(
  value: unknown,
  key: string,
  min: number,
  max: number,
  exclusiveMin = false,
) {
  if (value == null) {
    return null;
  }
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (exclusiveMin ? value <= min : value < min) ||
    value > max
  ) {
    throw new InvalidPricingInput('Invalid ' + key);
  }
  return value;
}

/** Validates the optional driver cost and income settings. */
export function parseEconomics(value: unknown): EconomicsSettings | null {
  if (value == null) {
    return null;
  }
  const data = object(value);
  const commissionRate = number(data.commissionRate, 'commissionRate', 0, 1);
  if (commissionRate === 1) {
    throw new InvalidPricingInput('commissionRate must be less than 1');
  }
  const costPerKm = number(data.costPerKm, 'costPerKm', 0, 1e6);
  const targetHourlyIncome = number(
    data.targetHourlyIncome,
    'targetHourlyIncome',
    0,
    1e7,
  );
  const additionalCosts = number(
    data.additionalCosts,
    'additionalCosts',
    0,
    1e7,
  );
  const roundingStep =
    number(data.roundingStep, 'roundingStep', 1, 1e6) ?? config.roundingStep;
  if (
    commissionRate === null ||
    costPerKm === null ||
    targetHourlyIncome === null ||
    additionalCosts === null
  ) {
    return null;
  }
  return {
    commissionRate,
    costPerKm,
    targetHourlyIncome,
    additionalCosts,
    roundingStep,
  };
}

function zone(value: unknown, key: string) {
  if (value == null) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 32 ||
    /[\x00-\x1f]/.test(value)
  ) {
    throw new InvalidPricingInput('Invalid ' + key);
  }
  return value.trim();
}

/** Validates and normalizes the pricing request body. */
export function parsePricingOrder(input: unknown): Order {
  const data = object(input);
  const {orderId, createdAt} = data;
  if (
    typeof orderId !== 'string' ||
    !orderId.trim() ||
    orderId.length > 128 ||
    /[\x00-\x1f]/.test(orderId)
  ) {
    throw new InvalidPricingInput('Invalid orderId');
  }
  const time = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  if (
    typeof createdAt !== 'string' ||
    !/^\d{4}-/.test(createdAt) ||
    time < 0 ||
    !Number.isFinite(time) ||
    new Date(time).toISOString() !== createdAt
  ) {
    throw new InvalidPricingInput(
      'createdAt must use canonical ISO 8601 with milliseconds and Z',
    );
  }
  const pickupDistanceKm = number(
    data.pickupDistanceKm,
    'pickupDistanceKm',
    0,
    2000,
  );
  return {
    orderId,
    createdAt: time,
    pickupDistanceKm,
    routeDistanceKm: number(
      data.routeDistanceKm,
      'routeDistanceKm',
      0,
      2000,
      true,
    ),
    routeDurationMinutes: number(
      data.routeDurationMinutes,
      'routeDurationMinutes',
      0,
      2880,
      true,
    ),
    pickupDurationMinutes:
      number(data.pickupDurationMinutes, 'pickupDurationMinutes', 0, 2880) ??
      (pickupDistanceKm === 0 ? 0 : null),
    passengerPrice: number(
      data.passengerPrice,
      'passengerPrice',
      0,
      2147483647,
      true,
    ),
    destinationZone: zone(data.destinationZone, 'destinationZone'),
    originZone: zone(data.originZone, 'originZone'),
    driverZone: zone(data.driverZone, 'driverZone'),
    economics: parseEconomics(data.economics),
  };
}
