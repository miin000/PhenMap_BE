CREATE OR REPLACE VIEW facility.tile_floors_current AS
SELECT f.id, e.id AS building_id, f.level AS floor_number, f.elevation_m,
       v.is_synthetic, v.geom, v.base_height_m, v.top_height_m,
       v.footprint_building_id
FROM facility.floor f
JOIN facility.building e ON e.id = f.building_id AND e.status = 'active'
JOIN facility.floor_version v ON v.floor_id = f.id AND v.valid_to IS NULL
WHERE f.status = 'active' AND v.geom IS NOT NULL;

CREATE OR REPLACE VIEW facility.tile_spaces AS
SELECT s.id, 'space'::text AS kind, v.name, v.space_type,
       f.building_id, f.floor_number, v.is_synthetic, v.geom
FROM facility.space s
JOIN facility.space_version v ON v.space_id = s.id
JOIN facility.floor f ON f.id = v.floor_id
JOIN facility.floor_version fv ON fv.floor_id = f.id AND fv.dataset_version_id = v.dataset_version_id
JOIN facility.dataset_version d ON d.id = v.dataset_version_id AND d.status = 'published';

CREATE OR REPLACE FUNCTION facility.versioned_mvt(
  layer_name text, tile_z integer, tile_x integer, tile_y integer, tile_query json
) RETURNS bytea
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, facility, public
AS $function$
DECLARE
  tile bytea;
  is_published boolean;
  tile_bounds geometry;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM facility.dataset_version
    WHERE id::text = tile_query->>'dataset_version' AND status = 'published'
  ) INTO is_published;
  IF NOT is_published THEN RETURN decode('', 'hex'); END IF;
  tile_bounds := ST_TileEnvelope(tile_z, tile_x, tile_y);

  CASE layer_name
    WHEN 'buildings' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'buildings', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT id::text AS id, code, name, type, status, num_floors, height_m,
               extrusion_eligible, quality_flags, is_synthetic,
               ST_AsMVTGeom(ST_Transform(geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.tile_buildings_current
        WHERE ST_Intersects(ST_Transform(geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    WHEN 'floors' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'floors', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT id::text AS id, building_id::text AS building_id, floor_number, elevation_m,
               is_synthetic, base_height_m, top_height_m, footprint_building_id::text AS footprint_building_id,
               ST_AsMVTGeom(ST_Transform(geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.tile_floors_current
        WHERE ST_Intersects(ST_Transform(geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    WHEN 'spaces' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'spaces', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT id::text AS id, kind, name, space_type, building_id::text AS building_id,
               floor_number, is_synthetic,
               ST_AsMVTGeom(ST_Transform(geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.tile_spaces
        WHERE ST_Intersects(ST_Transform(geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    WHEN 'parking_lots' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'parking_lots', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT id::text AS id, name, capacity, vehicle_type, is_synthetic,
               ST_AsMVTGeom(ST_Transform(geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.tile_parking_lots_current
        WHERE ST_Intersects(ST_Transform(geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    WHEN 'gates' THEN
      SELECT COALESCE(ST_AsMVT(rows, 'gates', 4096, 'geom'), decode('', 'hex')) INTO tile
      FROM (
        SELECT id::text AS id, name, card_required, is_synthetic,
               ST_AsMVTGeom(ST_Transform(geom, 3857), tile_bounds, 4096, 64, true) AS geom
        FROM facility.tile_gates_current
        WHERE ST_Intersects(ST_Transform(geom, 3857), tile_bounds)
      ) AS rows WHERE geom IS NOT NULL;
    ELSE
      RETURN decode('', 'hex');
  END CASE;
  RETURN COALESCE(tile, decode('', 'hex'));
END;
$function$;

ALTER TABLE facility.floor_version
  DROP CONSTRAINT IF EXISTS floor_version_status_check,
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS floor_number;
