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
}

/** Returns all eligible offers inside the first nonempty 2 km radius. */
export async function listDriverOffers(
  pool: Pool,
  driverId: string,
  driverZone: string,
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
      WITH eligible AS (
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
        WHERE $3::boolean AND o.status = 'open'
          AND (pickup.zone_id = $2::text OR d.distance_km IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM responses r
            WHERE r.order_id = o.id AND r.driver_id = $1)
          AND NOT EXISTS (SELECT 1 FROM driver_order_offers f
            WHERE f.order_id = o.id AND f.driver_id = $1 AND f.hidden)
          AND NOT EXISTS (SELECT 1 FROM driver_skipped_orders skipped
            WHERE skipped.order_id = o.id AND skipped.driver_id = $1)
      ), radius AS (
        SELECT 2 * GREATEST(1, ceil(min(distance_km) / 2)) AS km FROM eligible
      ), nearby AS (
        SELECT id, distance_km FROM eligible
        WHERE distance_km <= (SELECT km FROM radius)
      ), issued AS (
        INSERT INTO driver_order_offers (driver_id, order_id, distance_km)
        SELECT $1, new_offer.id, new_offer.distance_km
        FROM (
          SELECT o.id, n.distance_km
          FROM nearby n JOIN orders o ON o.id = n.id
          WHERE o.status = 'open' AND NOT EXISTS (
            SELECT 1 FROM driver_order_offers f
            WHERE f.driver_id = $1 AND f.order_id = o.id
          )
          FOR KEY SHARE OF o SKIP LOCKED
        ) new_offer
        ON CONFLICT DO NOTHING
        RETURNING order_id, offer_id, distance_km
      ), active_offers AS (
        SELECT order_id, offer_id, distance_km FROM issued
        UNION ALL
        SELECT f.order_id, f.offer_id, n.distance_km
        FROM nearby n JOIN driver_order_offers f ON f.order_id = n.id
        WHERE f.driver_id = $1 AND NOT f.hidden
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
          THEN f.offer_id END AS "offerId"
      FROM orders o
      LEFT JOIN active_offers f ON f.order_id = o.id
      LEFT JOIN responses r ON r.order_id = o.id AND r.driver_id = $1
        AND r.decision IN ('accept', 'counter')
      WHERE (o.status = 'assigned' AND o.driver_id = $1)
         OR r.price IS NOT NULL
         OR (o.status = 'open' AND f.offer_id IS NOT NULL)
      ORDER BY CASE WHEN o.status = 'assigned' AND o.driver_id = $1 THEN 0
                    WHEN r.price IS NULL THEN 1 ELSE 2 END,
        f.distance_km, o.created_at DESC, o.id
      `,
      [driverId, driverZone, shift.rowCount === 1],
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
  const count = await hideDriverOffers(pool, driverId, [{orderId, offerId}]);
  return count === 1;
}

/** Hides matching offer IDs together, scoped to the authenticated shift. */
export async function hideDriverOffers(
  pool: Pool,
  driverId: string,
  offers: {orderId: string; offerId?: string}[],
): Promise<number> {
  const result = await pool.query(
    `
    WITH shift AS (
      SELECT driver_id FROM driver_shifts WHERE driver_id = $1 FOR UPDATE
    )
    UPDATE driver_order_offers f
    SET hidden = true
    FROM shift, jsonb_to_recordset($2::jsonb) AS t("orderId" uuid, "offerId" uuid)
    WHERE f.driver_id = shift.driver_id AND f.order_id = t."orderId"
      AND (t."offerId" IS NULL OR f.offer_id = t."offerId")
    `,
    [driverId, JSON.stringify(offers)],
  );
  return result.rowCount ?? 0;
}
