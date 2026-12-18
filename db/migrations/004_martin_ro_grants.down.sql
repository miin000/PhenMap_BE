DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'martin_ro') THEN
    REVOKE SELECT ON facility.tile_buildings,
                    facility.tile_floors,
                    facility.tile_spaces,
                    facility.tile_parking_lots,
                    facility.tile_gates
      FROM martin_ro;
    REVOKE USAGE ON SCHEMA facility FROM martin_ro;
    EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM martin_ro', current_database());
  END IF;
END
$migration$;
