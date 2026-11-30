CREATE TEMP TABLE training_window ON COMMIT DROP AS
SELECT timestamp '2025-12-15 00:00:00' AS cutoff;

CREATE TEMP TABLE timing_stats ON COMMIT DROP AS
WITH order_times AS (
    SELECT o.from_zone, o.to_zone,
           (extract(isodow FROM o.created_ts) IN (6, 7))::integer AS day_type,
           extract(hour FROM o.created_ts)::integer AS hour_slot,
           CASE WHEN b.bid_ts >= o.created_ts AND b.accept_ts >= b.bid_ts AND b.pickup_s >= 0
                THEN (extract(epoch FROM b.accept_ts - o.created_ts) + b.pickup_s) / 60 END AS pickup_min,
           CASE WHEN o.trip_duration_s > 0 THEN o.trip_duration_s / 60.0 END AS trip_min
    FROM buddee.orders o
    CROSS JOIN training_window w
    LEFT JOIN LATERAL (
        SELECT b.bid_ts, b.accept_ts, b.pickup_s
        FROM buddee.bids b
        WHERE b.order_id = o.order_id AND b.accept_ts < w.cutoff
        ORDER BY b.accept_ts, b.bid_ts, b.row_id
        LIMIT 1
    ) b ON o.to_zone IS NOT NULL
    WHERE o.created_ts < w.cutoff AND o.from_zone IS NOT NULL
)
SELECT from_zone, to_zone, day_type, hour_slot, count(*) AS orders_count,
       count(pickup_min) AS pickup_samples,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY pickup_min) AS pickup_min,
       count(trip_min) AS trip_samples,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY trip_min) AS trip_min
FROM order_times
GROUP BY GROUPING SETS (
    (from_zone, day_type, hour_slot),
    (from_zone, to_zone, day_type, hour_slot),
    (from_zone, to_zone, day_type)
)
HAVING GROUPING(to_zone) = 1 OR to_zone IS NOT NULL;

CREATE TEMP TABLE training_orders ON COMMIT DROP AS
WITH completions AS (
    SELECT b.order_id, min(b.done_ts) AS done_ts
    FROM buddee.bids b CROSS JOIN training_window w
    WHERE b.bid_ts < w.cutoff AND b.accept_ts < w.cutoff
      AND b.done_ts < w.cutoff AND b.outcome = 'done'
    GROUP BY b.order_id
)
SELECT o.order_id, o.from_zone, o.to_zone, o.created_ts, o.trip_distance_m, o.trip_duration_s,
       o.passenger_price, c.done_ts, CASE WHEN c.done_ts IS NOT NULL THEN o.final_price END AS final_price,
       coalesce(c.done_ts, CASE WHEN o.cancel_ts < w.cutoff THEN o.cancel_ts END) AS closed_ts
FROM buddee.orders o
CROSS JOIN training_window w
LEFT JOIN completions c USING (order_id)
WHERE o.created_ts < w.cutoff AND o.from_zone IS NOT NULL AND o.to_zone IS NOT NULL;
CREATE UNIQUE INDEX ON training_orders (order_id);
ANALYZE training_orders;

CREATE TEMP TABLE training_bids ON COMMIT DROP AS
SELECT o.from_zone, o.to_zone, (extract(isodow FROM b.bid_ts) IN (6, 7))::integer AS day_type,
       extract(hour FROM b.bid_ts)::integer AS hour_slot, b.bid_price,
       floor(10 * b.bid_price::numeric / nullif(o.passenger_price, 0)) / 10 AS price_ratio,
       CASE WHEN b.pickup_m >= 0 THEN b.pickup_m / 500 * 500 END AS pickup_bucket,
       b.accept_ts < w.cutoff AS won, b.done_ts < w.cutoff AS completed,
       coalesce(b.bid_ts <= o.closed_ts AND b.outcome IN ('done', 'cancel', 'outbid')
           AND (b.accept_ts IS NULL OR b.accept_ts < w.cutoff)
           AND (b.done_ts IS NULL OR b.done_ts < w.cutoff)
           AND o.passenger_price > 0 AND b.bid_price > 0, false) AS eligible
FROM buddee.bids b
JOIN training_orders o USING (order_id)
CROSS JOIN training_window w
WHERE b.bid_ts < w.cutoff;

CREATE TEMP TABLE zone_stats ON COMMIT DROP AS
WITH demand AS (
    SELECT d.zone, (extract(isodow FROM d.slot_start) IN (6, 7))::integer AS day_type,
           extract(hour FROM d.slot_start)::integer * 4 + extract(minute FROM d.slot_start)::integer / 15 AS time_slot,
           sum(d.orders) AS orders_count, avg(d.orders::numeric / greatest(d.drivers_in_feed, 1)) AS demand_index,
           avg(d.drivers_in_feed) AS drivers_count, count(*) AS demand_samples
    FROM buddee.zone_demand d CROSS JOIN training_window w
    WHERE d.slot_start <= w.cutoff - interval '15 minutes' AND d.zone IS NOT NULL
    GROUP BY 1, 2, 3
), waits AS (
    SELECT o.to_zone AS zone, (extract(isodow FROM b.done_ts) IN (6, 7))::integer AS day_type,
           extract(hour FROM b.done_ts)::integer * 4 + extract(minute FROM b.done_ts)::integer / 15 AS time_slot,
           avg(extract(epoch FROM (following.bid_ts - b.done_ts)) / 60) AS expected_wait_min,
           count(following.bid_ts) AS wait_samples, count(*) - count(following.bid_ts) AS censored_wait_samples
    FROM buddee.bids b
    JOIN training_orders o USING (order_id)
    JOIN buddee.shifts s ON s.shift_id = b.shift_id AND s.driver_id = b.driver_id
    CROSS JOIN training_window w
    LEFT JOIN LATERAL (
        SELECT n.bid_ts
        FROM buddee.bids n
        JOIN training_orders next_order ON next_order.order_id = n.order_id
        WHERE n.shift_id = b.shift_id AND n.driver_id = b.driver_id AND n.order_id <> b.order_id
          AND n.bid_ts >= b.done_ts AND n.bid_ts <= s.shift_end AND n.bid_ts < w.cutoff
          AND n.accept_ts < w.cutoff
        ORDER BY n.bid_ts
        LIMIT 1
    ) following ON true
    WHERE b.outcome = 'done' AND b.done_ts = o.done_ts AND b.bid_ts < w.cutoff AND b.accept_ts < w.cutoff
      AND b.done_ts BETWEEN s.shift_start AND s.shift_end
    GROUP BY 1, 2, 3
)
SELECT zone, day_type, time_slot, orders_count, demand_index, drivers_count,
       coalesce(demand_samples, 0) AS demand_samples, expected_wait_min,
       coalesce(wait_samples, 0) AS wait_samples, coalesce(censored_wait_samples, 0) AS censored_wait_samples
FROM demand FULL JOIN waits USING (zone, day_type, time_slot);
CREATE UNIQUE INDEX ON zone_stats (zone, day_type, time_slot);
ANALYZE zone_stats;

CREATE TEMP TABLE probability_stats ON COMMIT DROP AS
SELECT from_zone, to_zone, day_type, hour_slot, price_ratio, pickup_bucket, count(*) AS bids_count,
       count(*) FILTER (WHERE won) AS wins_count, count(*) FILTER (WHERE completed) AS completions_count
FROM training_bids
WHERE eligible AND pickup_bucket IS NOT NULL
GROUP BY 1, 2, 3, 4, 5, 6;

CREATE TEMP TABLE route_stats ON COMMIT DROP AS
WITH orders AS (
    SELECT o.from_zone, o.to_zone, (extract(isodow FROM o.created_ts) IN (6, 7))::integer AS day_type,
           extract(hour FROM o.created_ts)::integer AS hour_slot, count(*) AS orders_count,
           count(o.done_ts) AS rides_count, avg(o.trip_distance_m) / 1000 AS avg_distance_km,
           avg(o.trip_duration_s) / 60 AS avg_duration_min, avg(o.passenger_price) AS avg_passenger_price,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY o.final_price) AS median_final_price,
           percentile_cont(0.25) WITHIN GROUP (ORDER BY o.final_price) AS price_p25,
           percentile_cont(0.75) WITHIN GROUP (ORDER BY o.final_price) AS price_p75,
           sum(o.final_price) FILTER (WHERE o.trip_distance_m > 0) * 1000.0
             / nullif(sum(o.trip_distance_m) FILTER (WHERE o.final_price IS NOT NULL AND o.trip_distance_m > 0), 0) AS revenue_per_km,
           sum(o.final_price) FILTER (WHERE o.trip_duration_s > 0) * 3600.0
             / nullif(sum(o.trip_duration_s) FILTER (WHERE o.final_price IS NOT NULL AND o.trip_duration_s > 0), 0) AS revenue_per_hour,
           avg(z.demand_index) AS destination_demand
    FROM training_orders o
    CROSS JOIN LATERAL (SELECT o.created_ts + o.trip_duration_s * interval '1 second' AS ts) arrival
    LEFT JOIN zone_stats z ON z.zone = o.to_zone
        AND z.day_type = (extract(isodow FROM arrival.ts) IN (6, 7))::integer
        AND z.time_slot = extract(hour FROM arrival.ts)::integer * 4 + extract(minute FROM arrival.ts)::integer / 15
    GROUP BY 1, 2, 3, 4
), bid_totals AS (
    SELECT from_zone, to_zone, day_type, hour_slot, count(*) AS bids_count
    FROM training_bids GROUP BY 1, 2, 3, 4
)
SELECT from_zone, to_zone, day_type, hour_slot, coalesce(o.orders_count, 0) AS orders_count,
       coalesce(b.bids_count, 0) AS bids_count, coalesce(o.rides_count, 0) AS rides_count,
       o.avg_distance_km, o.avg_duration_min, o.avg_passenger_price, o.median_final_price, o.price_p25, o.price_p75,
       o.revenue_per_km, o.revenue_per_hour, o.destination_demand
FROM orders o FULL JOIN bid_totals b USING (from_zone, to_zone, day_type, hour_slot);
