import {pool} from '../server/database.js';
import {InvalidInput} from './input.js';

function canonicalTimeZone(timeZone: string) {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(timeZone)) {
    throw new InvalidInput('Ожидается часовой пояс IANA');
  }
  try {
    return new Intl.DateTimeFormat('en', {timeZone}).resolvedOptions().timeZone;
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    throw new InvalidInput('Ожидается часовой пояс IANA');
  }
}

/** Reads earnings and completed orders for the driver's local day. */
export async function readDriverStatistics(
  driverId: string,
  timeZone: string,
  now = new Date(),
) {
  const canonicalZone = canonicalTimeZone(timeZone);
  // A local date comparison includes both occurrences of repeated local times.
  const {
    rows: [result],
  } = await pool.query<{
    local_date: string;
    completed_orders: string;
    gross_earnings_rub: string;
    potentially_incomplete: boolean;
  }>(
    `
    WITH local_day AS (
      SELECT ($3::timestamptz AT TIME ZONE $2)::date AS today
    )
    SELECT to_char(today, 'YYYY-MM-DD') AS local_date,
      count(*) FILTER (WHERE (completed_at AT TIME ZONE $2)::date = today) AS completed_orders,
      coalesce(sum(final_price) FILTER (WHERE (completed_at AT TIME ZONE $2)::date = today), 0) AS gross_earnings_rub,
      coalesce(bool_or(o.id IS NOT NULL AND completed_at IS NULL), false) AS potentially_incomplete
    FROM local_day
    LEFT JOIN orders o ON o.driver_id = $1 AND o.status = 'completed'
    GROUP BY today
  `,
    [driverId, canonicalZone, now],
  );
  return {
    ...result!,
    completed_orders: Number(result!.completed_orders),
    gross_earnings_rub: Number(result!.gross_earnings_rub),
    time_zone: timeZone,
  };
}

// The active row supplies the start time of an open shift. Ended shifts are
// reconstructed from consecutive start/end events for this driver.
const SHIFT_CTES = `
  shift_events AS (
    SELECT kind, occurred_at,
      lead(kind) OVER event_order AS next_kind,
      lead(occurred_at) OVER event_order AS next_at
    FROM driver_shift_events
    WHERE driver_id = $1 AND occurred_at <= $2::timestamptz
    WINDOW event_order AS (ORDER BY occurred_at, id)
  ), shift_intervals AS (
    SELECT occurred_at AS starts_at, next_at AS ends_at, false AS active
    FROM shift_events WHERE kind = 'started' AND next_kind = 'ended' AND occurred_at <= next_at
    UNION ALL
    SELECT started_at, $2::timestamptz, true
    FROM driver_shifts WHERE driver_id = $1 AND started_at <= $2::timestamptz
  ), driver_orders AS (
    SELECT completed_at, final_price FROM orders WHERE driver_id = $1 AND status = 'completed'
  )
`;

/** Rounds a currency amount to two decimal places. */
export function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

function perHour(amount: number, seconds: number) {
  return seconds > 0 ? roundMoney((amount * 3600) / seconds) : null;
}

/** Aggregates driver performance over a period. */
export async function readDriverPerformance(
  driverId: string,
  timeZone: string,
  now = new Date(),
) {
  const {rows} = await pool.query<{
    day_offset: number;
    local_date: string;
    recorded_shift_seconds: number;
    gross_earnings_rub: string;
    completed_orders: string;
    earnings_in_recorded_shifts_rub: string;
    potentially_incomplete: boolean;
  }>(
    `
    WITH ${SHIFT_CTES}, days AS (
      SELECT day_offset, ($2::timestamptz AT TIME ZONE $3)::date - day_offset AS local_day
      FROM (VALUES (0), (1)) AS offsets(day_offset)
    ), midnights AS (
      SELECT DISTINCT day::timestamp AS wall_time
      FROM days CROSS JOIN LATERAL (VALUES (local_day), (local_day + 1)) AS boundaries(day)
    ), boundary_instants AS (
      SELECT wall_time, CASE WHEN earlier AT TIME ZONE $3 = wall_time THEN least(standard, earlier)
        ELSE standard END AS instant
      FROM midnights
      CROSS JOIN LATERAL (SELECT wall_time AT TIME ZONE $3 AS standard,
        ((wall_time - interval '1 day') AT TIME ZONE $3) + interval '24 hours' AS earlier) AS candidates
    ), spans AS (
      SELECT days.*, from_day.instant AS starts_at, least(until_day.instant, $2::timestamptz) AS ends_at
      FROM days
      JOIN boundary_instants from_day ON from_day.wall_time = days.local_day
      JOIN boundary_instants until_day ON until_day.wall_time = days.local_day + 1
    )
    SELECT day_offset, to_char(local_day, 'YYYY-MM-DD') AS local_date,
      coalesce((
        SELECT sum(extract(epoch FROM upper(part) - lower(part)))
        FROM unnest(recorded.periods) AS part
      ), 0)::double precision AS recorded_shift_seconds,
      stats.*, EXISTS (SELECT 1 FROM driver_orders WHERE completed_at IS NULL) AS potentially_incomplete
    FROM spans
    CROSS JOIN LATERAL (
      SELECT coalesce(range_agg(tstzrange(greatest(i.starts_at, spans.starts_at),
        least(i.ends_at, spans.ends_at), '[)')), '{}'::tstzmultirange) AS periods
      FROM shift_intervals i
      WHERE greatest(i.starts_at, spans.starts_at) < least(i.ends_at, spans.ends_at)
    ) AS recorded
    CROSS JOIN LATERAL (
      SELECT count(*) AS completed_orders, coalesce(sum(final_price), 0) AS gross_earnings_rub,
        coalesce(sum(final_price) FILTER (WHERE recorded.periods @> completed_at), 0) AS earnings_in_recorded_shifts_rub
      FROM driver_orders
      WHERE (completed_at AT TIME ZONE $3)::date = spans.local_day AND completed_at <= $2::timestamptz
    ) AS stats
    ORDER BY day_offset
  `,
    [driverId, now, canonicalTimeZone(timeZone)],
  );
  return rows.map((row) => {
    const {day_offset, ...day} = row;
    return {
      ...day,
      time_zone: timeZone,
      is_partial: day_offset === 0,
      gross_earnings_rub: Number(day.gross_earnings_rub),
      completed_orders: Number(day.completed_orders),
      earnings_in_recorded_shifts_rub: Number(
        day.earnings_in_recorded_shifts_rub,
      ),
      gross_income_per_hour_rub: perHour(
        Number(day.earnings_in_recorded_shifts_rub),
        day.recorded_shift_seconds,
      ),
    };
  });
}

/** Reads earnings and order counts for a driver's shift. */
export async function readShiftSummary(
  driverId: string,
  timeZone: string,
  now = new Date(),
) {
  // The timezone is validated and returned so the client can render the ISO instants.
  canonicalTimeZone(timeZone);
  const {
    rows: [shift],
  } = await pool.query<{
    starts_at: Date;
    ends_at: Date;
    active: boolean;
    completed_orders: string;
    gross_earnings_rub: string;
    potentially_incomplete: boolean;
  }>(
    `
    WITH ${SHIFT_CTES}, selected AS (
      SELECT * FROM shift_intervals ORDER BY active DESC, ends_at DESC, starts_at DESC LIMIT 1
    )
    SELECT selected.*, stats.*, EXISTS (SELECT 1 FROM driver_orders WHERE completed_at IS NULL) AS potentially_incomplete
    FROM selected
    CROSS JOIN LATERAL (
      SELECT count(*) AS completed_orders, coalesce(sum(final_price), 0) AS gross_earnings_rub
      FROM driver_orders
      WHERE completed_at >= selected.starts_at AND completed_at < selected.ends_at
    ) AS stats
  `,
    [driverId, now],
  );
  if (!shift) {
    return null;
  }
  const completed = Number(shift.completed_orders);
  const gross = Number(shift.gross_earnings_rub);
  const seconds = (shift.ends_at.getTime() - shift.starts_at.getTime()) / 1000;
  const {ends_at, ...data} = shift;
  return {
    ...data,
    time_zone: timeZone,
    ends_at: shift.active ? null : ends_at,
    as_of: now,
    duration_seconds: seconds,
    completed_orders: completed,
    gross_earnings_rub: gross,
    average_order_price_rub: completed ? roundMoney(gross / completed) : null,
    gross_income_per_hour_rub: perHour(gross, seconds),
  };
}
