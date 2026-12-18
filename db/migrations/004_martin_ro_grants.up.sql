DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'martin_ro') THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO martin_ro', current_database());
    GRANT USAGE ON SCHEMA facility TO martin_ro;
    GRANT SELECT ON facility.tile_buildings,
                    facility.tile_floors,
                    facility.tile_spaces,
                    facility.tile_parking_lots,
                    facility.tile_gates
      TO martin_ro;
  END IF;
END
$migration$;
