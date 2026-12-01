BEGIN;

CREATE TABLE IF NOT EXISTS driver_shifts (
    driver_id text PRIMARY KEY,
    started_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS driver_shift_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    driver_id text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('started', 'ended')),
    occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
    id uuid PRIMARY KEY,
    passenger_id text NOT NULL,
    create_request_id text NOT NULL,
    pickup text NOT NULL,
    destination text NOT NULL,
    offered_price integer NOT NULL CHECK (offered_price > 0),
    status text NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'assigned', 'cancelled', 'completed')),
    driver_id text,
    final_price integer CHECK (final_price > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (passenger_id, create_request_id),
    CHECK (
        (status IN ('open', 'cancelled') AND driver_id IS NULL AND final_price IS NULL)
        OR
        (status IN ('assigned', 'completed') AND driver_id IS NOT NULL AND final_price IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS driver_order_offers (
    driver_id text NOT NULL REFERENCES driver_shifts(driver_id) ON DELETE CASCADE,
    order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    distance_km double precision NOT NULL CHECK (distance_km >= 0),
    offer_id uuid NOT NULL DEFAULT gen_random_uuid(),
    hidden boolean NOT NULL DEFAULT false,
    PRIMARY KEY (driver_id, order_id)
);

ALTER TABLE driver_order_offers
    ADD COLUMN IF NOT EXISTS recommended boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS offer_id uuid NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN IF NOT EXISTS hidden boolean NOT NULL DEFAULT false;

-- Preserve already hidden offers when upgrading from server-side expiry.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'driver_order_offers'::regclass
          AND attname = 'expires_at' AND NOT attisdropped
    ) THEN
        UPDATE driver_order_offers SET hidden = true WHERE expires_at <= now();
        ALTER TABLE driver_order_offers DROP COLUMN expires_at;
    END IF;
END $$;

-- Kept across shifts and cleared together with order history.
CREATE TABLE IF NOT EXISTS driver_skipped_orders (
    driver_id text NOT NULL,
    order_id uuid NOT NULL,
    PRIMARY KEY (driver_id, order_id)
);

CREATE TABLE IF NOT EXISTS responses (
    order_id uuid NOT NULL REFERENCES orders(id),
    driver_id text NOT NULL,
    decision text NOT NULL CHECK (decision IN ('accept', 'counter', 'decline')),
    price integer CHECK (price > 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (order_id, driver_id),
    CHECK ((decision = 'decline') = (price IS NULL))
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS completed_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS replayed boolean NOT NULL DEFAULT false;
ALTER TABLE responses ADD COLUMN IF NOT EXISTS replayed boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS orders_passenger_created_idx ON orders (passenger_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_open_created_idx ON orders (created_at DESC) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS orders_driver_created_idx ON orders (driver_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_driver_completed_idx ON orders (driver_id) WHERE status = 'completed';
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_assignment_per_driver_idx
    ON orders (driver_id) WHERE status = 'assigned';

COMMIT;
