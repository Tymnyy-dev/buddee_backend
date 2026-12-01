import type {Pool} from 'pg';

interface DriverOffer {
  id: string;
  pickup: string;
  destination: string;
  offeredPrice: number;
  finalPrice: number | null;
  respondedPrice: number | null;
  assignedToDriver: boolean;
  status: 'open' | 'assigned' | 'completed' | 'cancelled';
  bidResult: 'received' | 'not_received' | null;
  createdAt: Date;
  replayed: boolean;
  distanceKm: number | null;
  offerId: string | null;
  recommended: boolean;
}

type Candidate = Pick<DriverOffer,
  'id' | 'pickup' | 'destination' | 'offeredPrice' | 'createdAt' | 'distanceKm'> & {
  shiftStartedAt: Date;
};

/** Fills separate timed slots for two recommended and three other offers. */
export async function listDriverOffers(
  pool: Pool,
  driverId: string,
  driverZone: string,
  scoreCandidate: (candidate: Candidate) => Promise<number | null>,
): Promise<DriverOffer[]> {
  const {rows: candidates} = await pool.query<Candidate>(
    `
        WITH current_shift AS (
          SELECT started_at FROM driver_shifts WHERE driver_id = $1
        ), capacity AS (
          SELECT GREATEST(0, 5 - count(*)) AS remaining,
            COALESCE(bool_or(f.distance_km <= 1), false) AS has_near_offer
          FROM driver_order_offers f JOIN orders o ON o.id = f.order_id
          WHERE f.driver_id = $1 AND NOT f.hidden
            AND o.status = 'open'
            AND NOT EXISTS (SELECT 1 FROM responses r
              WHERE r.order_id = o.id AND r.driver_id = $1)
        ), nearby AS (
          SELECT o.id, CASE WHEN o.pickup = 'Зона ' || $2::text THEN 0
            ELSE d.distance_km END AS distance_km, o.created_at
          FROM orders o
          CROSS JOIN LATERAL (
            SELECT substring(o.pickup FROM '^Зона ([1-9][0-9]{0,15})$') AS zone_id
          ) pickup
          LEFT JOIN pricing.zone_distances d
            ON pickup.zone_id IS NOT NULL
            AND d.zone_a = LEAST($2::text COLLATE "C", pickup.zone_id COLLATE "C")
            AND d.zone_b = GREATEST($2::text COLLATE "C", pickup.zone_id COLLATE "C")
          WHERE o.status = 'open' AND EXISTS (SELECT 1 FROM current_shift)
            AND (SELECT remaining > 0 FROM capacity)
            AND (o.pickup = 'Зона ' || $2::text OR d.distance_km IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM responses r
              WHERE r.order_id = o.id AND r.driver_id = $1)
            AND NOT EXISTS (SELECT 1 FROM driver_order_offers f
              WHERE f.order_id = o.id AND f.driver_id = $1)
            AND NOT EXISTS (SELECT 1 FROM driver_skipped_orders skipped
              WHERE skipped.order_id = o.id AND skipped.driver_id = $1)
        ), closest AS (
          SELECT id, distance_km FROM nearby
          WHERE distance_km <= 1
            OR (NOT (SELECT has_near_offer FROM capacity)
                AND NOT EXISTS (SELECT 1 FROM nearby WHERE distance_km <= 1))
          ORDER BY distance_km, created_at DESC, id
          LIMIT 5
        )
        SELECT c.id, o.pickup, o.destination, o.offered_price AS "offeredPrice",
          o.created_at AS "createdAt", c.distance_km AS "distanceKm",
          s.started_at AS "shiftStartedAt"
        FROM closest c JOIN orders o ON o.id = c.id CROSS JOIN current_shift s
        ORDER BY c.distance_km, o.created_at DESC, c.id
    `,
    [driverId, driverZone],
  );
  // Price the preview before taking a shift lock or starting a timer.
  const scored = await Promise.all(candidates.map(async (candidate) => ({
    candidate,
    score: await scoreCandidate(candidate),
  })));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const {rows: [shift]} = await client.query<{started_at: Date}>(
      'SELECT started_at FROM driver_shifts WHERE driver_id = $1 FOR UPDATE',
      [driverId],
    );
    if (shift && +shift.started_at === +(candidates[0]?.shiftStartedAt ?? NaN)) {
      const {rows: [slots]} = await client.query<{
        recommended: number;
        ordinary: number;
      }>(
        `
        SELECT count(*) FILTER (WHERE f.recommended)::int AS recommended,
          count(*) FILTER (WHERE NOT f.recommended)::int AS ordinary
        FROM driver_order_offers f JOIN orders o ON o.id = f.order_id
        WHERE f.driver_id = $1 AND NOT f.hidden
          AND o.status = 'open'
          AND NOT EXISTS (SELECT 1 FROM responses r
            WHERE r.order_id = o.id AND r.driver_id = $1)
        `,
        [driverId],
      );
      const recommended = scored
        .filter(({score}) => score !== null && score >= 76)
        .sort((a, b) => b.score! - a.score!)
        .slice(0, Math.max(0, 2 - slots!.recommended));
      const ordinary = scored.filter(({score}) => score === null || score < 76)
        .slice(0, Math.max(0, 3 - slots!.ordinary));
      const offers = [
        ...recommended.map(({candidate}) => ({...candidate, recommended: true})),
        ...ordinary.map(({candidate}) => ({...candidate, recommended: false})),
      ];
      if (offers.length) {
        await client.query(
          `
          INSERT INTO driver_order_offers
            (driver_id, order_id, distance_km, recommended)
          SELECT $1, id, distance_km, recommended
          FROM (
            SELECT o.id, c."distanceKm" AS distance_km, c.recommended
            FROM jsonb_to_recordset($2::jsonb) AS c(id uuid, "distanceKm" float8, recommended boolean)
            JOIN orders o ON o.id = c.id
            WHERE o.status = 'open'
              AND NOT EXISTS (SELECT 1 FROM responses r
                WHERE r.order_id = o.id AND r.driver_id = $1)
            FOR KEY SHARE OF o SKIP LOCKED
          ) locked
          ON CONFLICT DO NOTHING
          `,
          [driverId, JSON.stringify(offers)],
        );
      }
    }

    const {rows} = await client.query<DriverOffer>(
      `
      SELECT o.id, o.pickup, o.destination, o.offered_price AS "offeredPrice",
        CASE WHEN o.driver_id = $1 THEN o.final_price END AS "finalPrice",
        COALESCE(o.driver_id = $1, false) AS "assignedToDriver",
        o.status, o.created_at AS "createdAt", o.replayed,
        COALESCE(r.price, o.final_price) AS "respondedPrice",
        CASE WHEN r.price IS NOT NULL AND o.final_price IS NOT NULL
          THEN CASE WHEN r.price < o.final_price THEN 'received' ELSE 'not_received' END
        END AS "bidResult",
        f.distance_km AS "distanceKm", COALESCE(f.recommended, false) AS recommended,
        CASE WHEN o.status = 'open' AND r.price IS NULL
          THEN f.offer_id END AS "offerId"
      FROM orders o
      LEFT JOIN driver_order_offers f ON f.order_id = o.id AND f.driver_id = $1
      LEFT JOIN responses r ON r.order_id = o.id AND r.driver_id = $1
        AND r.decision IN ('accept', 'counter')
      WHERE (o.status = 'assigned' AND o.driver_id = $1)
         OR r.price IS NOT NULL
         OR (o.status = 'open' AND NOT f.hidden AND NOT EXISTS (
               SELECT 1 FROM responses rejected
               WHERE rejected.order_id = o.id AND rejected.driver_id = $1
             ))
      ORDER BY CASE WHEN o.status = 'assigned' AND o.driver_id = $1 THEN 0
                    WHEN r.price IS NULL THEN 1 ELSE 2 END,
        f.distance_km, o.created_at DESC, o.id
      `,
      [driverId],
    );
    await client.query('COMMIT');
    return rows;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Hides an offer for its driver so it stays excluded for that driver. */
export async function hideDriverOffer(
  pool: Pool,
  driverId: string,
  orderId: string,
  offerId?: string,
): Promise<boolean> {
  const result = await pool.query(
    `
    WITH shift AS (
      SELECT driver_id FROM driver_shifts WHERE driver_id = $1 FOR UPDATE
    )
    UPDATE driver_order_offers f
    SET hidden = true
    FROM shift
    WHERE f.driver_id = shift.driver_id AND f.order_id = $2
      AND ($3::uuid IS NULL OR f.offer_id = $3)
    `,
    [driverId, orderId, offerId ?? null],
  );
  return result.rowCount === 1;
}
