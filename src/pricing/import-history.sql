WITH source_orders AS (
    SELECT o.*,
           row_number() OVER (PARTITION BY order_id ORDER BY created_ts NULLS LAST, row_id) AS duplicate_rank
    FROM buddee.orders o
    WHERE o.created_ts < timestamp '2025-12-15' OR o.created_ts IS NULL
), normalized AS (
    SELECT o.order_id::text AS id, o.created_ts AS created_at,
           b.done_ts AS completed_at,
           CASE WHEN b.done_ts IS NULL AND o.cancel_ts >= o.created_ts AND o.cancel_ts < timestamp '2025-12-15'
                THEN o.cancel_ts END AS cancelled_at,
           CASE WHEN length(trim(o.from_zone)) BETWEEN 1 AND 32 THEN trim(o.from_zone) END AS origin_zone,
           CASE WHEN length(trim(o.to_zone)) BETWEEN 1 AND 32 THEN trim(o.to_zone) END AS destination_zone,
           CASE WHEN o.trip_distance_m > 0 THEN o.trip_distance_m / 1000.0 END AS route_km,
           CASE WHEN o.trip_duration_s > 0 THEN o.trip_duration_s / 60.0 END AS route_min,
           CASE WHEN b.pickup_m >= 0 THEN b.pickup_m / 1000.0 END AS pickup_km,
           CASE WHEN b.pickup_s >= 0 THEN b.pickup_s / 60.0 END AS pickup_min,
           CASE WHEN o.passenger_price > 0 THEN o.passenger_price END AS passenger_price,
           CASE WHEN b.bid_price > 0 THEN b.bid_price END AS accepted_bid_price,
           CASE WHEN b.done_ts IS NOT NULL AND o.final_price > 0 THEN o.final_price END AS final_price,
           array_remove(ARRAY[
             CASE WHEN o.duplicate_rank > 1 THEN 'duplicate_order' END,
             CASE WHEN o.order_id IS NULL OR o.order_id <= 0 THEN 'invalid_order_id' END,
             CASE WHEN o.created_ts IS NULL THEN 'invalid_created_time' END,
             CASE WHEN o.trip_distance_m IS NULL OR o.trip_distance_m <= 0 THEN 'missing_or_invalid_route_distance' END,
             CASE WHEN o.trip_duration_s IS NULL OR o.trip_duration_s <= 0 THEN 'missing_or_invalid_route_duration' END,
             CASE WHEN o.passenger_price <= 0 THEN 'invalid_passenger_price' END,
             CASE WHEN o.final_price <= 0 THEN 'invalid_final_price' END,
             CASE WHEN b.done_ts IS NULL THEN 'no_confirmed_completion_before_cutoff' END,
             CASE WHEN b.done_ts IS NOT NULL AND o.final_price IS NULL THEN 'missing_final_price' END
           ], NULL) AS exclusions,
           o.duplicate_rank = 1 AND o.order_id > 0 AND o.created_ts IS NOT NULL AS eligible
    FROM source_orders o
    LEFT JOIN LATERAL (
        SELECT b.done_ts, b.pickup_m, b.pickup_s, b.bid_price
        FROM buddee.bids b
        WHERE o.duplicate_rank = 1 AND b.order_id = o.order_id AND b.outcome = 'done'
          AND b.bid_ts >= o.created_ts AND b.accept_ts >= b.bid_ts AND b.done_ts >= b.accept_ts
          AND b.done_ts < timestamp '2025-12-15'
          AND (o.cancel_ts IS NULL OR o.cancel_ts > b.done_ts)
          AND (o.status IS DISTINCT FROM 'cancel' OR o.cancel_ts >= timestamp '2025-12-15')
        ORDER BY b.done_ts, b.accept_ts, b.row_id
        LIMIT 1
    ) b ON true
)
SELECT * FROM normalized
