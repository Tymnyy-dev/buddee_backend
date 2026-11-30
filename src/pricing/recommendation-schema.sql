CREATE SCHEMA IF NOT EXISTS pricing;

CREATE TABLE IF NOT EXISTS pricing.history_import (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision uuid NOT NULL,
    cutoff timestamp NOT NULL,
    imported_at timestamptz NOT NULL DEFAULT now(),
    quality jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS pricing.trip_features (
    id text PRIMARY KEY,
    created_at timestamp NOT NULL,
    completed_at timestamp,
    cancelled_at timestamp,
    origin_zone text,
    destination_zone text,
    route_km double precision,
    route_min double precision,
    pickup_km double precision,
    pickup_min double precision,
    passenger_price integer,
    accepted_bid_price integer,
    final_price integer,
    exclusions text[] NOT NULL
);

CREATE INDEX IF NOT EXISTS pricing_trip_search_idx
    ON pricing.trip_features (route_km, completed_at)
    WHERE final_price IS NOT NULL AND completed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS pricing_trip_created_idx ON pricing.trip_features (created_at);
CREATE INDEX IF NOT EXISTS pricing_trip_zone_idx ON pricing.trip_features (origin_zone, created_at);

CREATE INDEX IF NOT EXISTS pricing_trip_route_idx ON pricing.trip_features (origin_zone, destination_zone, created_at)
    WHERE completed_at IS NOT NULL AND route_km IS NOT NULL AND route_min IS NOT NULL;

CREATE TABLE IF NOT EXISTS pricing.recommendation_demand (
    day date NOT NULL,
    zone text NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 0 AND 47),
    created integer NOT NULL,
    completed integer NOT NULL,
    cancelled integer NOT NULL,
    dropoffs integer NOT NULL,
    PRIMARY KEY (day, zone, slot)
);
CREATE INDEX IF NOT EXISTS pricing_demand_slot_idx ON pricing.recommendation_demand (slot, day);

CREATE TABLE IF NOT EXISTS pricing.zone_distances (
    zone_a varchar(32) NOT NULL,
    zone_b varchar(32) NOT NULL,
    distance_km double precision NOT NULL,
    PRIMARY KEY (zone_a, zone_b),
    CHECK (zone_a COLLATE "C" <= zone_b COLLATE "C"),
    CHECK (distance_km >= 0 AND distance_km < 'Infinity'::double precision),
    CHECK (zone_a <> zone_b OR distance_km = 0)
);

CREATE TABLE IF NOT EXISTS pricing.recommendation_log (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    algorithm_version text NOT NULL,
    config_version text NOT NULL,
    history_revision uuid,
    history_cutoff timestamp,
    status text NOT NULL
);
