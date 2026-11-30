CREATE SCHEMA IF NOT EXISTS pricing;

CREATE TABLE IF NOT EXISTS pricing.route_pricing (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    from_zone varchar(32) NOT NULL,
    to_zone varchar(32) NOT NULL,
    day_type smallint NOT NULL CHECK (day_type IN (0, 1)),
    hour_slot smallint NOT NULL CHECK (hour_slot BETWEEN 0 AND 23),
    orders_count integer NOT NULL,
    bids_count integer NOT NULL,
    rides_count integer NOT NULL,
    avg_distance_km real,
    avg_duration_min real,
    avg_passenger_price real,
    median_final_price real,
    price_p25 real,
    price_p75 real,
    min_price integer,
    recommended_price integer,
    premium_price integer,
    win_probability real,
    completion_probability real,
    revenue_per_km real,
    revenue_per_hour real,
    destination_demand real,
    confidence real,
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (from_zone, to_zone, day_type, hour_slot)
);

CREATE TABLE IF NOT EXISTS pricing.route_bid_probability (
    route_pricing_id bigint REFERENCES pricing.route_pricing(id) ON DELETE CASCADE,
    price_ratio numeric NOT NULL CHECK (price_ratio >= 0),
    pickup_bucket integer NOT NULL CHECK (pickup_bucket >= 0),
    bids_count integer NOT NULL CHECK (bids_count > 0),
    wins_count integer NOT NULL,
    completions_count integer NOT NULL,
    win_probability real NOT NULL,
    completion_probability real NOT NULL,
    PRIMARY KEY (route_pricing_id, price_ratio, pickup_bucket),
    CHECK (completions_count BETWEEN 0 AND wins_count AND wins_count <= bids_count)
);

CREATE TABLE IF NOT EXISTS pricing.zone_time_stats (
    zone varchar(32) NOT NULL,
    day_type smallint NOT NULL CHECK (day_type IN (0, 1)),
    time_slot smallint NOT NULL CHECK (time_slot BETWEEN 0 AND 95),
    demand_index real,
    drivers_count real,
    demand_samples integer NOT NULL,
    expected_wait_min real,
    wait_samples integer NOT NULL,
    censored_wait_samples integer NOT NULL,
    PRIMARY KEY (zone, day_type, time_slot)
);

ALTER TABLE pricing.zone_time_stats
    ADD COLUMN IF NOT EXISTS orders_count integer;

CREATE TABLE IF NOT EXISTS pricing.zone_distances (
    zone_a varchar(32) NOT NULL,
    zone_b varchar(32) NOT NULL,
    distance_km double precision NOT NULL,
    PRIMARY KEY (zone_a, zone_b),
    CHECK (zone_a COLLATE "C" <= zone_b COLLATE "C"),
    CHECK (distance_km >= 0 AND distance_km < 'Infinity'::double precision),
    CHECK (zone_a <> zone_b OR distance_km = 0)
);

CREATE TABLE IF NOT EXISTS pricing.timing_stats (
    from_zone varchar(32) NOT NULL,
    to_zone varchar(32),
    day_type smallint NOT NULL CHECK (day_type IN (0, 1)),
    hour_slot smallint CHECK (hour_slot BETWEEN 0 AND 23),
    orders_count integer NOT NULL,
    pickup_samples integer NOT NULL,
    pickup_min double precision,
    trip_samples integer NOT NULL,
    trip_min double precision,
    CHECK (to_zone IS NOT NULL OR hour_slot IS NOT NULL),
    UNIQUE NULLS NOT DISTINCT (from_zone, to_zone, day_type, hour_slot)
);
