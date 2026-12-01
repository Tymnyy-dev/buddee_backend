import type {Pool} from 'pg';
import {withHistorySnapshot} from '../analytics/history.js';
import {config} from '../pricing/config.js';
import type {EconomicsSettings} from '../pricing/model.js';
import {readPricingSnapshot} from '../pricing/service.js';
import {roundMoney} from './statistics.js';

/** Supported dimensions for segmenting order performance. */
export type StrategyGrouping = 'pickup' | 'trip' | 'order_type';

const PICKUP_BANDS = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 5],
  [5, null],
] as const;
const TRIP_BANDS = [
  [0, 5],
  [5, 10],
  [10, null],
] as const;

function band(bounds: readonly [number, number | null]) {
  return {from_km: bounds[0], to_km_exclusive: bounds[1]};
}

/** Compares order outcomes across groups to inform driver strategy. */
export function readOrderStrategy(
  pool: Pool,
  now: number,
  settings: EconomicsSettings,
  grouping: StrategyGrouping,
) {
  return withHistorySnapshot(
    pool,
    async (client) => {
      const snapshot = await readPricingSnapshot(client);
      if (!snapshot) {
        return null;
      }
      const cutoff = new Date(
        Math.min(now, Date.parse(snapshot.cutoff)),
      ).toISOString();
      const {costPerKm, commissionRate, targetHourlyIncome, additionalCosts} =
        settings;
      const {rows} = await client.query<{
        pickup_band: number | null;
        trip_band: number | null;
        samples: number;
        observation_days: number;
        median_net_income_per_hour_rub: number;
        share_at_target: number;
      }>(
        `
      WITH samples AS (
        SELECT created_at::date AS day,
          CASE WHEN $7 <> 'trip' THEN width_bucket(pickup_km, ARRAY[0, 1, 2, 3, 5]::float8[]) - 1 END AS pickup_band,
          CASE WHEN $7 <> 'pickup' THEN width_bucket(route_km, ARRAY[0, 5, 10]::float8[]) - 1 END AS trip_band,
          (final_price * (1 - $2::float8) - (route_km + pickup_km) * $3::float8 - $4::float8)
            * 60 / (route_min + pickup_min) AS per_hour
        FROM pricing.trip_features
        WHERE created_at >= $1::timestamp - interval '28 days' AND created_at < $1::timestamp
          AND completed_at < $1::timestamp AND final_price > 0
          AND route_km > 0 AND route_km < 'Infinity'::float8
          AND pickup_km >= 0 AND pickup_km < 'Infinity'::float8
          AND route_min > 0 AND route_min < 'Infinity'::float8
          AND pickup_min >= 0 AND pickup_min < 'Infinity'::float8
      )
      SELECT pickup_band, trip_band, count(*)::int AS samples, count(DISTINCT day)::int AS observation_days,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY per_hour) AS median_net_income_per_hour_rub,
        count(*) FILTER (WHERE per_hour >= $5::float8)::float8 / count(*) AS share_at_target
      FROM samples GROUP BY pickup_band, trip_band
      HAVING count(*) >= $6 AND count(DISTINCT day) >= $8
      ORDER BY median_net_income_per_hour_rub DESC, share_at_target DESC, samples DESC, pickup_band, trip_band
    `,
        [
          cutoff,
          commissionRate,
          costPerKm,
          additionalCosts,
          targetHourlyIncome,
          Math.ceil(config.minimumEffective),
          grouping,
          config.demandMinimumDays,
        ],
      );
      const groups = rows.map(
        ({pickup_band, trip_band, share_at_target, ...metrics}) => ({
          ...metrics,
          ...(pickup_band === null
            ? {}
            : {pickup_distance: band(PICKUP_BANDS[pickup_band]!)}),
          ...(trip_band === null
            ? {}
            : {trip_distance: band(TRIP_BANDS[trip_band]!)}),
          median_net_income_per_hour_rub: roundMoney(
            metrics.median_net_income_per_hour_rub,
          ),
          share_at_target_percent: roundMoney(share_at_target * 100),
        }),
      );
      return {
        source: 'historical_trip_economics',
        history_cutoff: cutoff,
        lookback_days: 28,
        target_hourly_income_rub: targetHourlyIncome,
        groups,
      };
    },
    null,
  );
}
