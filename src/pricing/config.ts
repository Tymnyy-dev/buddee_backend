/** Version attached to pricing recommendations. */
export const algorithmVersion = '1.0.0';

/** Built-in pricing parameters used when configuration omits a setting. */
export const defaults = {
  version: '1',
  weights: [0.3, 0.25, 0.15, 0.1, 0.15, 0.05],
  bandwidth: 0.35,
  targetMatches: 30,
  weekdayMinimumDays: 14,
  levels: [
    [30, 0.1, 0.5],
    [60, 0.2, 1],
    [120, 0.3, 2],
    [720, 0.4, 4],
  ],
  minimumEffective: 12,
  minimumSimilarity: 0.5,
  maximumRelativeSpread: 0.8,
  highConfidenceDays: 7,
  highConfidenceCoverage: 0.85,
  veryProfitableRatio: 1.2,
  targetAboveMarketRatio: 1.2,
  roundingStep: 10,
  demandMinimumDays: 3,
  demandMinimumOrders: 10,
  demandNeighborKm: 3,
  demandHorizonMinutes: 60,
  demandRatios: [0.4, 0.75, 1.25, 1.75],
  demandAdjustments: [0, 0, 0, 0, 0],
};

/** Applies and validates overrides to the built-in pricing settings. */
export function parseConfig(raw: string | undefined) {
  if (!raw) {
    return defaults;
  }
  const overrides: unknown = JSON.parse(raw);
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error('PRICING_CONFIG must be an object');
  }
  for (const key of Object.keys(overrides)) {
    if (!Object.hasOwn(defaults, key)) {
      throw new Error('Unknown PRICING_CONFIG key: ' + key);
    }
  }
  const config = {...defaults, ...overrides};
  const positive = (n: unknown) =>
    typeof n === 'number' && Number.isFinite(n) && n > 0;
  const vector = (
    value: unknown,
    size: number,
    valid: (n: unknown) => boolean,
  ) => Array.isArray(value) && value.length === size && value.every(valid);
  const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n);
  if (
    typeof config.version !== 'string' ||
    !config.version.trim() ||
    !vector(config.weights, 6, (n) => finite(n) && Number(n) >= 0) ||
    !config.weights.some((n) => n > 0) ||
    !vector(config.levels, 4, (level) => vector(level, 3, positive)) ||
    config.levels.some(
      (level, i) =>
        i > 0 && level.some((value, j) => value < config.levels[i - 1]![j]!),
    ) ||
    !vector(config.demandRatios, 4, positive) ||
    config.demandRatios.some(
      (value, i) => i > 0 && value <= config.demandRatios[i - 1]!,
    ) ||
    !vector(config.demandAdjustments, 5, finite)
  ) {
    throw new Error('Invalid PRICING_CONFIG vectors or version');
  }
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    if (typeof defaults[key] === 'number' && !positive(config[key])) {
      throw new Error('Invalid PRICING_CONFIG value: ' + key);
    }
  }
  if (
    ![
      config.targetMatches,
      config.weekdayMinimumDays,
      config.highConfidenceDays,
      config.demandMinimumDays,
    ].every(Number.isSafeInteger) ||
    config.roundingStep < 1 ||
    config.minimumSimilarity > 1 ||
    config.highConfidenceCoverage > 1 ||
    config.veryProfitableRatio < 1 ||
    config.targetAboveMarketRatio < 1 ||
    ![30, 60].includes(config.demandHorizonMinutes)
  ) {
    throw new Error('Invalid PRICING_CONFIG thresholds');
  }
  return config;
}

/** Pricing parameters resolved from the process environment. */
export const config = parseConfig(process.env.PRICING_CONFIG);

/** Shape of the resolved pricing algorithm parameters. */
export type PricingConfig = typeof defaults;
