ALTER TABLE facility.change_set ADD COLUMN based_layout_version integer;
ALTER TABLE facility.room_geometry ADD COLUMN is_synthetic boolean NOT NULL DEFAULT true;

CREATE TABLE facility.room_geometry_snapshot (
  room_id uuid NOT NULL REFERENCES facility.room(id) ON DELETE RESTRICT,
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  floor_id uuid NOT NULL REFERENCES facility.floor(id) ON DELETE RESTRICT,
  building_id uuid NOT NULL REFERENCES facility.building(id) ON DELETE RESTRICT,
  layout_version_id uuid NOT NULL REFERENCES facility.layout_version(id) ON DELETE RESTRICT,
  room_code text NOT NULL,
  room_name text NOT NULL,
  room_type_code text NOT NULL,
  room_type_color text NOT NULL,
  capacity integer,
  position_note text,
  room_status text NOT NULL CHECK (room_status IN ('active','unplaced','archived')),
  x numeric(10,3) NOT NULL,
  y numeric(10,3) NOT NULL,
  width_m numeric(8,3) NOT NULL CHECK (width_m > 0),
  depth_m numeric(8,3) NOT NULL CHECK (depth_m > 0),
  geom_local geometry(Polygon, 0) NOT NULL,
  geom_4326 geometry(Polygon, 4326) NOT NULL,
  is_synthetic boolean NOT NULL DEFAULT true,
  PRIMARY KEY (room_id, dataset_version_id),
  CHECK (ST_SRID(geom_local)=0 AND ST_IsValid(geom_local)),
  CHECK (ST_SRID(geom_4326)=4326 AND ST_IsValid(geom_4326))
);
CREATE INDEX room_geometry_snapshot_geom_gix ON facility.room_geometry_snapshot USING gist (geom_4326);
CREATE INDEX room_geometry_snapshot_floor_idx ON facility.room_geometry_snapshot(dataset_version_id,floor_id,room_code);

CREATE FUNCTION facility.tile_rooms(z integer, x integer, y integer, query json)
RETURNS bytea LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, facility, public
AS $function$
DECLARE
  tile bytea;
  dataset_id uuid;
  tile_bounds geometry;
BEGIN
  dataset_id := NULLIF(query->>'dataset_version','')::uuid;
  IF NOT EXISTS (SELECT 1 FROM facility.dataset_version
    WHERE id=dataset_id AND status IN ('published','retired')) THEN
    RETURN decode('', 'hex');
  END IF;
  tile_bounds := ST_TileEnvelope(z,x,y);
  SELECT COALESCE(ST_AsMVT(rows,'rooms',4096,'geom'),decode('','hex')) INTO tile
  FROM (
    SELECT s.room_id::text AS id,s.room_code AS code,s.room_name AS name,
      s.room_type_code AS room_type,s.room_type_color AS room_color,s.capacity,
      s.room_status AS status,s.building_id::text AS building_id,s.floor_id::text AS floor_id,
      f.level AS floor_number,s.is_synthetic,s.position_note,
      ST_AsMVTGeom(ST_Transform(s.geom_4326,3857),tile_bounds,4096,64,true) AS geom
    FROM facility.room_geometry_snapshot s
    JOIN facility.floor f ON f.id=s.floor_id
    WHERE s.dataset_version_id=dataset_id AND s.room_status='active'
      AND ST_Intersects(ST_Transform(s.geom_4326,3857),tile_bounds)
  ) rows WHERE geom IS NOT NULL;
  RETURN COALESCE(tile,decode('','hex'));
END;
$function$;

REVOKE ALL ON FUNCTION facility.tile_rooms(integer,integer,integer,json) FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='martin_ro') THEN
    GRANT EXECUTE ON FUNCTION facility.tile_rooms(integer,integer,integer,json) TO martin_ro;
  END IF;
END;
$grants$;
