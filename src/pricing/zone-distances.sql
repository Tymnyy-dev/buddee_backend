DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM buddee.zone_distances
        WHERE zone_a IS NULL OR zone_b IS NULL OR distance_km IS NULL
           OR btrim(zone_a) = '' OR btrim(zone_b) = ''
           OR char_length(zone_a) > 32 OR char_length(zone_b) > 32
           OR distance_km < 0 OR distance_km >= 'Infinity'::double precision
           OR (zone_a = zone_b AND distance_km <> 0)
    ) THEN
        RAISE EXCEPTION 'Invalid zone or distance in buddee.zone_distances';
    END IF;
END
$$;

CREATE TEMP TABLE zone_distances ON COMMIT DROP AS
SELECT least(zone_a COLLATE "C", zone_b COLLATE "C") AS zone_a,
       greatest(zone_a COLLATE "C", zone_b COLLATE "C") AS zone_b,
       min(distance_km) AS distance_km,
       max(distance_km) AS max_distance_km
FROM buddee.zone_distances
GROUP BY 1, 2;

DO $$
DECLARE
    conflict record;
BEGIN
    SELECT zone_a, zone_b INTO conflict
    FROM zone_distances
    WHERE distance_km <> max_distance_km
    ORDER BY zone_a, zone_b LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'Conflicting zone distances for % and %', conflict.zone_a, conflict.zone_b;
    END IF;
END
$$;

ALTER TABLE zone_distances DROP COLUMN max_distance_km;
