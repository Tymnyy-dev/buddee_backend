INSERT INTO pricing.route_pricing (
    from_zone, to_zone, day_type, hour_slot, orders_count, bids_count, rides_count,
    avg_distance_km, avg_duration_min, avg_passenger_price, median_final_price, price_p25, price_p75,
    revenue_per_km, revenue_per_hour, destination_demand
)
SELECT from_zone, to_zone, day_type, hour_slot, orders_count, bids_count, rides_count,
       avg_distance_km, avg_duration_min, avg_passenger_price, median_final_price, price_p25, price_p75,
       revenue_per_km, revenue_per_hour, destination_demand
FROM route_stats
WHERE true
ON CONFLICT (from_zone, to_zone, day_type, hour_slot) DO UPDATE SET
    orders_count = excluded.orders_count, bids_count = excluded.bids_count, rides_count = excluded.rides_count,
    avg_distance_km = excluded.avg_distance_km, avg_duration_min = excluded.avg_duration_min,
    avg_passenger_price = excluded.avg_passenger_price, median_final_price = excluded.median_final_price,
    price_p25 = excluded.price_p25, price_p75 = excluded.price_p75,
    revenue_per_km = excluded.revenue_per_km, revenue_per_hour = excluded.revenue_per_hour,
    destination_demand = excluded.destination_demand, confidence = NULL, updated_at = excluded.updated_at;

DELETE FROM pricing.route_bid_probability;
DELETE FROM pricing.route_pricing r
WHERE NOT EXISTS (
    SELECT 1 FROM route_stats s
    WHERE (s.from_zone, s.to_zone, s.day_type, s.hour_slot) = (r.from_zone, r.to_zone, r.day_type, r.hour_slot)
);

INSERT INTO pricing.route_bid_probability (
    route_pricing_id, price_ratio, pickup_bucket, bids_count, wins_count,
    completions_count, win_probability, completion_probability
)
SELECT r.id, b.price_ratio, b.pickup_bucket, b.bids_count, b.wins_count, b.completions_count,
       b.wins_count::numeric / b.bids_count, b.completions_count::numeric / b.bids_count
FROM probability_stats b JOIN pricing.route_pricing r USING (from_zone, to_zone, day_type, hour_slot);

DELETE FROM pricing.zone_time_stats;
INSERT INTO pricing.zone_time_stats (
    zone, day_type, time_slot, orders_count, demand_index, drivers_count,
    demand_samples, expected_wait_min, wait_samples, censored_wait_samples
)
SELECT zone, day_type, time_slot, orders_count, demand_index, drivers_count,
       demand_samples, expected_wait_min, wait_samples, censored_wait_samples
FROM zone_stats;

DELETE FROM pricing.zone_distances;
INSERT INTO pricing.zone_distances (zone_a, zone_b, distance_km)
SELECT zone_a, zone_b, distance_km FROM zone_distances;

DELETE FROM pricing.timing_stats;
INSERT INTO pricing.timing_stats (
    from_zone, to_zone, day_type, hour_slot, orders_count, pickup_samples, pickup_min, trip_samples, trip_min
)
SELECT from_zone, to_zone, day_type, hour_slot, orders_count, pickup_samples, pickup_min, trip_samples, trip_min
FROM timing_stats;
