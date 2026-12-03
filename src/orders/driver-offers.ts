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
  /** Stable per-driver number shown as "Заказ №N"; null once not actionable. */
  feedNumber: number | null;
}

const offerLimit = 5;

const eligibleOffers = `
  SELECT o.id, CASE WHEN pickup.zone_id = $2::text THEN 0
    ELSE d.distance_km END AS distance_km
  FROM orders o
  CROSS JOIN LATERAL (
    SELECT substring(o.pickup FROM '^Зона ([1-9][0-9]{0,15})$') AS zone_id
  ) pickup
  LEFT JOIN pricing.zone_distances d
    ON pickup.zone_id IS NOT NULL
    AND d.zone_a = LEAST($2::text COLLATE "C", pickup.zone_id COLLATE "C")
    AND d.zone_b = GREATEST($2::text COLLATE "C", pickup.zone_id COLLATE "C")
  WHERE o.status = 'open'
    AND EXISTS (SELECT 1 FROM driver_shifts WHERE driver_id = $1)
    AND (pickup.zone_id = $2::text OR d.distance_km IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM responses r
      WHERE r.order_id = o.id AND r.driver_id = $1)
    AND NOT EXISTS (SELECT 1 FROM driver_order_offers f
      WHERE f.order_id = o.id AND f.driver_id = $1 AND f.hidden)
    AND NOT EXISTS (SELECT 1 FROM driver_skipped_orders skipped
      WHERE skipped.order_id = o.id AND skipped.driver_id = $1)
`;

type OfferCandidate = Pick<DriverOffer,
  'id' | 'pickup' | 'destination' | 'offeredPrice' | 'status' |
  'createdAt' | 'replayed' | 'distanceKm'>;

/** An actionable offer identified by its feed number. */
export interface ResolvedOffer {
  orderId: string;
  offerId: string;
}

/** Finds candidates within the smallest 2 km radius that can fill the feed. */
export async function listOfferCandidates(
  pool: Pool,
  driverId: string,
  driverZone: string,
): Promise<OfferCandidate[]> {
  const {rows} = await pool.query<OfferCandidate>(`
    WITH eligible AS (${eligibleOffers}), nearest AS (
      SELECT distance_km FROM eligible ORDER BY distance_km LIMIT $3
    )
    SELECT o.id, o.pickup, o.destination, o.offered_price AS "offeredPrice",
      o.status, o.created_at AS "createdAt", o.replayed,
      e.distance_km AS "distanceKm"
    FROM eligible e JOIN orders o ON o.id = e.id
    WHERE e.distance_km <= (
      SELECT 2 * GREATEST(1, ceil(max(distance_km) / 2)) FROM nearest
    )
  `, [driverId, driverZone, offerLimit]);
  return rows;
}

/** Issues up to five offers in rank order after rechecking eligibility. */
export async function listDriverOffers(
  pool: Pool,
  driverId: string,
  driverZone: string,
  rankedIds: string[],
): Promise<DriverOffer[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const shift = await client.query(
      'SELECT 1 FROM driver_shifts WHERE driver_id = $1 FOR UPDATE',
      [driverId],
    );

    const {rows} = await client.query<DriverOffer>(
      `
      WITH eligible AS (${eligibleOffers}), selected AS MATERIALIZED (
        SELECT o.id, e.distance_km, ranked.position
        FROM unnest($3::uuid[]) WITH ORDINALITY AS ranked(id, position)
        JOIN eligible e ON e.id = ranked.id
        JOIN orders o ON o.id = e.id
        WHERE $5::boolean AND o.status = 'open'
        ORDER BY ranked.position
        LIMIT $4
        FOR KEY SHARE OF o SKIP LOCKED
      ), issued AS (
        INSERT INTO driver_order_offers
          (driver_id, order_id, distance_km, feed_number)
        SELECT $1, n.id, n.distance_km,
          base.last_number + row_number() OVER (ORDER BY n.position)
        FROM (
          SELECT s.id, s.distance_km, s.position
          FROM selected s
          WHERE NOT EXISTS (
            SELECT 1 FROM driver_order_offers f
            WHERE f.driver_id = $1 AND f.order_id = s.id
          )
        ) n
        CROSS JOIN (
          SELECT COALESCE(max(feed_number), 0) AS last_number
          FROM driver_order_offers WHERE driver_id = $1
        ) base
        RETURNING order_id, offer_id, feed_number
      ), active_offers AS (
        SELECT s.id AS order_id, COALESCE(i.offer_id, f.offer_id) AS offer_id,
          COALESCE(i.feed_number, f.feed_number) AS feed_number,
          s.distance_km, s.position
        FROM selected s
        LEFT JOIN issued i ON i.order_id = s.id
        LEFT JOIN driver_order_offers f ON f.driver_id = $1 AND f.order_id = s.id
      )
      SELECT o.id, o.pickup, o.destination, o.offered_price AS "offeredPrice",
        CASE WHEN o.driver_id = $1 THEN o.final_price END AS "finalPrice",
        COALESCE(o.driver_id = $1, false) AS "assignedToDriver",
        o.status, o.created_at AS "createdAt", o.replayed,
        COALESCE(r.price, o.final_price) AS "respondedPrice",
        CASE WHEN r.price IS NOT NULL AND o.final_price IS NOT NULL
          THEN CASE WHEN r.price < o.final_price THEN 'received' ELSE 'not_received' END
        END AS "bidResult",
        f.distance_km AS "distanceKm",
        CASE WHEN o.status = 'open' AND r.price IS NULL
          THEN f.offer_id END AS "offerId",
        CASE WHEN o.status = 'open' AND r.price IS NULL
          THEN f.feed_number END AS "feedNumber"
      FROM orders o
      LEFT JOIN active_offers f ON f.order_id = o.id
      LEFT JOIN responses r ON r.order_id = o.id AND r.driver_id = $1
        AND r.decision IN ('accept', 'counter')
      WHERE (o.status = 'assigned' AND o.driver_id = $1)
         OR r.price IS NOT NULL
         OR (o.status = 'open' AND f.offer_id IS NOT NULL)
      ORDER BY CASE WHEN o.status = 'assigned' AND o.driver_id = $1 THEN 0
                    WHEN r.price IS NULL THEN 1 ELSE 2 END,
        f.position, o.created_at DESC, o.id
      `,
      [driverId, driverZone, rankedIds, offerLimit, shift.rowCount === 1],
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

/** Finds the driver's actionable offer by its feed number. */
export async function resolveOfferByNumber(
  pool: Pool,
  driverId: string,
  feedNumber: number,
): Promise<ResolvedOffer | null> {
  const {rows} = await pool.query<ResolvedOffer>(
    `
    SELECT f.order_id AS "orderId", f.offer_id AS "offerId"
    FROM driver_order_offers f
    JOIN orders o ON o.id = f.order_id
    WHERE f.driver_id = $1 AND f.feed_number = $2
      AND NOT f.hidden AND o.status = 'open'
      AND NOT EXISTS (SELECT 1 FROM responses r
        WHERE r.order_id = f.order_id AND r.driver_id = f.driver_id)
    `,
    [driverId, feedNumber],
  );
  return rows[0] ?? null;
}

/** Hides an offer for its driver so it stays excluded for that driver. */
export async function hideDriverOffer(
  pool: Pool,
  driverId: string,
  target: {orderId: string; offerId?: string} | {feedNumber: number},
): Promise<boolean> {
  const count = await hideDriverOffers(pool, driverId, [target]);
  return count === 1;
}

/** Hides matching offer IDs together, scoped to the authenticated shift. */
export async function hideDriverOffers(
  pool: Pool,
  driverId: string,
  offers: ({orderId: string; offerId?: string} | {feedNumber: number})[],
): Promise<number> {
  const result = await pool.query(
    `
    WITH shift AS (
      SELECT driver_id FROM driver_shifts WHERE driver_id = $1 FOR UPDATE
    )
    UPDATE driver_order_offers f
    SET hidden = true
    FROM shift, jsonb_to_recordset($2::jsonb)
      AS t("orderId" uuid, "offerId" uuid, "feedNumber" integer)
    WHERE f.driver_id = shift.driver_id
      AND CASE WHEN t."feedNumber" IS NOT NULL
        THEN f.feed_number = t."feedNumber"
        ELSE f.order_id = t."orderId"
          AND (t."offerId" IS NULL OR f.offer_id = t."offerId") END
    `,
    [driverId, JSON.stringify(offers)],
  );
  return result.rowCount ?? 0;
}
