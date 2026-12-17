CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE facility.building
  ADD COLUMN code text,
  ADD COLUMN name text,
  ADD COLUMN anchor_lng double precision,
  ADD COLUMN anchor_lat double precision,
  ADD COLUMN rotation_deg numeric(7,2) NOT NULL DEFAULT 0,
  ADD COLUMN status text NOT NULL DEFAULT 'active',
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

UPDATE facility.building b
SET code = COALESCE(
      (SELECT NULLIF(v.code, '') FROM facility.building_version v
       JOIN facility.dataset_version d ON d.id = v.dataset_version_id
       WHERE v.building_id = b.id ORDER BY d.created_at DESC, v.id DESC LIMIT 1),
      b.uid
    ),
    name = COALESCE(
      (SELECT NULLIF(v.name, '') FROM facility.building_version v
       JOIN facility.dataset_version d ON d.id = v.dataset_version_id
       WHERE v.building_id = b.id ORDER BY d.created_at DESC, v.id DESC LIMIT 1),
      b.uid
    ),
    anchor_lng = (SELECT ST_X(ST_PointOnSurface(v.footprint)) FROM facility.building_version v
                  JOIN facility.dataset_version d ON d.id = v.dataset_version_id
                  WHERE v.building_id = b.id ORDER BY d.created_at DESC, v.id DESC LIMIT 1),
    anchor_lat = (SELECT ST_Y(ST_PointOnSurface(v.footprint)) FROM facility.building_version v
                  JOIN facility.dataset_version d ON d.id = v.dataset_version_id
                  WHERE v.building_id = b.id ORDER BY d.created_at DESC, v.id DESC LIMIT 1);

ALTER TABLE facility.building
  ALTER COLUMN code SET NOT NULL,
  ALTER COLUMN name SET NOT NULL,
  ALTER COLUMN anchor_lng SET NOT NULL,
  ALTER COLUMN anchor_lat SET NOT NULL,
  ADD CONSTRAINT building_status_check CHECK (status IN ('active', 'archived'));
CREATE UNIQUE INDEX building_code_uidx ON facility.building (code);

ALTER TABLE facility.building_version
  ADD COLUMN floor_count integer NOT NULL DEFAULT 0,
  ADD COLUMN valid_from timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN valid_to timestamptz;

WITH ordered AS (
  SELECT v.id, d.created_at AS valid_from,
         lead(d.created_at) OVER (PARTITION BY v.building_id ORDER BY d.created_at, v.id) AS valid_to
  FROM facility.building_version v
  JOIN facility.dataset_version d ON d.id = v.dataset_version_id
)
UPDATE facility.building_version v
SET valid_from = ordered.valid_from,
    valid_to = ordered.valid_to,
    floor_count = v.num_floors
FROM ordered
WHERE ordered.id = v.id;

ALTER TABLE facility.building_version
  ADD CONSTRAINT building_version_floor_count_check CHECK (floor_count >= 0),
  ADD CONSTRAINT building_version_validity_excl
    EXCLUDE USING gist (
      building_id WITH =,
      tstzrange(valid_from, valid_to, '[)') WITH &&
    );
CREATE INDEX building_version_current_idx ON facility.building_version (building_id) WHERE valid_to IS NULL;

ALTER TABLE facility.campus_version
  ADD COLUMN source_attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN is_synthetic boolean NOT NULL DEFAULT false,
  ADD COLUMN valid_from timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN valid_to timestamptz;
WITH ordered AS (
  SELECT v.id, d.created_at AS valid_from,
         lead(d.created_at) OVER (PARTITION BY v.campus_id ORDER BY d.created_at, v.id) AS valid_to
  FROM facility.campus_version v
  JOIN facility.dataset_version d ON d.id = v.dataset_version_id
)
UPDATE facility.campus_version v
SET valid_from = ordered.valid_from,
    valid_to = ordered.valid_to
FROM ordered
WHERE ordered.id = v.id;
ALTER TABLE facility.campus_version
  ADD CONSTRAINT campus_version_validity_excl
    EXCLUDE USING gist (
      campus_id WITH =,
      tstzrange(valid_from, valid_to, '[)') WITH &&
    );

ALTER TABLE facility.floor
  ADD COLUMN level integer,
  ADD COLUMN name text,
  ADD COLUMN sort_order integer,
  ADD COLUMN elevation_m numeric(8,2) NOT NULL DEFAULT 0,
  ADD COLUMN status text NOT NULL DEFAULT 'active';

UPDATE facility.floor
SET level = floor_number,
    name = 'Tầng ' || floor_number::text,
    sort_order = floor_number;

ALTER TABLE facility.floor
  ALTER COLUMN level SET NOT NULL,
  ALTER COLUMN name SET NOT NULL,
  ALTER COLUMN sort_order SET NOT NULL,
  ADD CONSTRAINT floor_status_check CHECK (status IN ('active', 'archived')),
  ADD CONSTRAINT floor_id_building_unique UNIQUE (id, building_id);
ALTER TABLE facility.floor DROP CONSTRAINT floor_building_id_floor_number_key;
CREATE UNIQUE INDEX floor_active_building_number_uidx ON facility.floor (building_id, floor_number) WHERE status='active';
CREATE UNIQUE INDEX floor_active_building_level_uidx ON facility.floor (building_id, level) WHERE status='active';

ALTER TABLE facility.floor_version
  ADD COLUMN valid_from timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN valid_to timestamptz;

WITH ordered AS (
  SELECT v.id, d.created_at AS valid_from,
         lead(d.created_at) OVER (PARTITION BY v.floor_id ORDER BY d.created_at, v.id) AS valid_to
  FROM facility.floor_version v
  JOIN facility.dataset_version d ON d.id = v.dataset_version_id
)
UPDATE facility.floor_version v
SET valid_from = ordered.valid_from,
    valid_to = ordered.valid_to
FROM ordered
WHERE ordered.id = v.id;

ALTER TABLE facility.floor_version
  ADD CONSTRAINT floor_version_validity_excl
    EXCLUDE USING gist (
      floor_id WITH =,
      tstzrange(valid_from, valid_to, '[)') WITH &&
    );
CREATE INDEX floor_version_current_idx ON facility.floor_version (floor_id) WHERE valid_to IS NULL;

ALTER TABLE facility.space_version
  ADD COLUMN valid_from timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN valid_to timestamptz;
WITH ordered AS (
  SELECT v.id, d.created_at AS valid_from,
         lead(d.created_at) OVER (PARTITION BY v.space_id ORDER BY d.created_at, v.id) AS valid_to
  FROM facility.space_version v
  JOIN facility.dataset_version d ON d.id = v.dataset_version_id
)
UPDATE facility.space_version v
SET valid_from = ordered.valid_from,
    valid_to = ordered.valid_to
FROM ordered
WHERE ordered.id = v.id;
ALTER TABLE facility.space_version
  ADD CONSTRAINT space_version_validity_excl
    EXCLUDE USING gist (
      space_id WITH =,
      tstzrange(valid_from, valid_to, '[)') WITH &&
    );
CREATE INDEX space_version_current_idx ON facility.space_version (space_id) WHERE valid_to IS NULL;

ALTER TABLE facility.parking_lot_version
  ADD COLUMN valid_from timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN valid_to timestamptz;
WITH ordered AS (
  SELECT v.id, d.created_at AS valid_from,
         lead(d.created_at) OVER (PARTITION BY v.parking_lot_id ORDER BY d.created_at, v.id) AS valid_to
  FROM facility.parking_lot_version v
  JOIN facility.dataset_version d ON d.id = v.dataset_version_id
)
UPDATE facility.parking_lot_version v
SET valid_from = ordered.valid_from,
    valid_to = ordered.valid_to
FROM ordered
WHERE ordered.id = v.id;
ALTER TABLE facility.parking_lot_version
  ADD CONSTRAINT parking_lot_version_validity_excl
    EXCLUDE USING gist (
      parking_lot_id WITH =,
      tstzrange(valid_from, valid_to, '[)') WITH &&
    );
CREATE INDEX parking_lot_version_current_idx ON facility.parking_lot_version (parking_lot_id) WHERE valid_to IS NULL;

ALTER TABLE facility.gate_version
  ADD COLUMN valid_from timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN valid_to timestamptz;
WITH ordered AS (
  SELECT v.id, d.created_at AS valid_from,
         lead(d.created_at) OVER (PARTITION BY v.gate_id ORDER BY d.created_at, v.id) AS valid_to
  FROM facility.gate_version v
  JOIN facility.dataset_version d ON d.id = v.dataset_version_id
)
UPDATE facility.gate_version v
SET valid_from = ordered.valid_from,
    valid_to = ordered.valid_to
FROM ordered
WHERE ordered.id = v.id;
ALTER TABLE facility.gate_version
  ADD CONSTRAINT gate_version_validity_excl
    EXCLUDE USING gist (
      gate_id WITH =,
      tstzrange(valid_from, valid_to, '[)') WITH &&
    );
CREATE INDEX gate_version_current_idx ON facility.gate_version (gate_id) WHERE valid_to IS NULL;

ALTER TABLE facility.change_set
  ADD COLUMN status text NOT NULL DEFAULT 'draft',
  ADD COLUMN scope_floor_id uuid REFERENCES facility.floor(id),
  ADD COLUMN created_by text,
  ADD COLUMN published_at timestamptz,
  ADD COLUMN based_dataset_version_id uuid REFERENCES facility.dataset_version(id),
  ADD COLUMN draft_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT change_set_status_check CHECK (status IN ('draft', 'review', 'published', 'discarded'));

CREATE TABLE facility.building_layout_config (
  building_id uuid PRIMARY KEY REFERENCES facility.building(id) ON DELETE CASCADE,
  room_depth_m numeric(8,2) CHECK (room_depth_m IS NULL OR room_depth_m > 0),
  move_axis text NOT NULL DEFAULT 'both' CHECK (move_axis IN ('x', 'y', 'both')),
  grid_m numeric(8,3) NOT NULL DEFAULT 0.5 CHECK (grid_m > 0),
  snap_threshold_px numeric(7,2) NOT NULL DEFAULT 8 CHECK (snap_threshold_px >= 0),
  min_room_gap_m numeric(8,3) NOT NULL DEFAULT 0 CHECK (min_room_gap_m >= 0),
  allow_shared_wall boolean NOT NULL DEFAULT true,
  allow_overlap boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE facility.floor_layout_override (
  floor_id uuid PRIMARY KEY REFERENCES facility.floor(id) ON DELETE CASCADE,
  room_depth_m numeric(8,2) CHECK (room_depth_m IS NULL OR room_depth_m > 0),
  move_axis text CHECK (move_axis IS NULL OR move_axis IN ('x', 'y', 'both')),
  grid_m numeric(8,3) CHECK (grid_m IS NULL OR grid_m > 0),
  snap_threshold_px numeric(7,2) CHECK (snap_threshold_px IS NULL OR snap_threshold_px >= 0),
  min_room_gap_m numeric(8,3) CHECK (min_room_gap_m IS NULL OR min_room_gap_m >= 0),
  allow_shared_wall boolean,
  allow_overlap boolean,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE facility.floor_geometry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  floor_id uuid NOT NULL REFERENCES facility.floor(id) ON DELETE CASCADE,
  boundary geometry(Polygon, 0) NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  is_synthetic boolean NOT NULL DEFAULT false,
  CHECK (ST_SRID(boundary) = 0 AND ST_IsValid(boundary)),
  EXCLUDE USING gist (
    floor_id WITH =,
    tstzrange(valid_from, valid_to, '[)') WITH &&
  )
);
CREATE INDEX floor_geometry_boundary_gix ON facility.floor_geometry USING gist (boundary);
CREATE INDEX floor_geometry_current_idx ON facility.floor_geometry (floor_id) WHERE valid_to IS NULL;

CREATE TABLE facility.room_type (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  color text NOT NULL,
  fixed_depth boolean NOT NULL DEFAULT false,
  width_resizable boolean NOT NULL DEFAULT false,
  min_width_m numeric(8,2),
  max_width_m numeric(8,2),
  has_capacity boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  CHECK (min_width_m IS NULL OR min_width_m > 0),
  CHECK (max_width_m IS NULL OR max_width_m > 0),
  CHECK (min_width_m IS NULL OR max_width_m IS NULL OR max_width_m >= min_width_m)
);

CREATE TABLE facility.room_template (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  room_type_id uuid NOT NULL REFERENCES facility.room_type(id),
  capacity_param_key text,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE facility.room (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  building_id uuid NOT NULL REFERENCES facility.building(id),
  floor_id uuid NOT NULL,
  code text NOT NULL,
  room_type_id uuid NOT NULL REFERENCES facility.room_type(id),
  name text NOT NULL,
  capacity integer CHECK (capacity IS NULL OR capacity >= 0),
  position_note text,
  status text NOT NULL DEFAULT 'unplaced' CHECK (status IN ('active', 'unplaced', 'archived')),
  source_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (building_id, code),
  FOREIGN KEY (floor_id, building_id) REFERENCES facility.floor(id, building_id)
);
CREATE INDEX room_floor_idx ON facility.room (floor_id, status, code);

CREATE TABLE facility.layout_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  floor_id uuid NOT NULL REFERENCES facility.floor(id),
  version integer NOT NULL CHECK (version > 0),
  change_set_id uuid NOT NULL REFERENCES facility.change_set(id),
  created_by text,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (floor_id, version)
);

CREATE TABLE facility.room_geometry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL REFERENCES facility.room(id),
  geom_local geometry(Polygon, 0) NOT NULL,
  geom_4326 geometry(Polygon, 4326),
  x numeric(10,3) NOT NULL,
  y numeric(10,3) NOT NULL,
  width_m numeric(8,3) NOT NULL CHECK (width_m > 0),
  depth_m numeric(8,3) NOT NULL CHECK (depth_m > 0),
  layout_version_id uuid REFERENCES facility.layout_version(id),
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  CHECK (ST_SRID(geom_local) = 0 AND ST_IsValid(geom_local)),
  CHECK (geom_4326 IS NULL OR (ST_SRID(geom_4326) = 4326 AND ST_IsValid(geom_4326))),
  EXCLUDE USING gist (
    room_id WITH =,
    tstzrange(valid_from, valid_to, '[)') WITH &&
  )
);
CREATE INDEX room_geometry_local_gix ON facility.room_geometry USING gist (geom_local);
CREATE INDEX room_geometry_4326_gix ON facility.room_geometry USING gist (geom_4326) WHERE geom_4326 IS NOT NULL;
CREATE INDEX room_geometry_current_idx ON facility.room_geometry (room_id) WHERE valid_to IS NULL;

CREATE TABLE facility.room_group (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  floor_id uuid NOT NULL REFERENCES facility.floor(id),
  kind text NOT NULL CHECK (kind IN ('adjacent', 'connected', 'other')),
  source_notation text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE facility.room_group_member (
  group_id uuid NOT NULL REFERENCES facility.room_group(id) ON DELETE CASCADE,
  room_id uuid NOT NULL REFERENCES facility.room(id),
  sort_order integer NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, room_id)
);
CREATE TABLE facility.room_adjacency (
  room_a_id uuid NOT NULL REFERENCES facility.room(id),
  room_b_id uuid NOT NULL REFERENCES facility.room(id),
  source_notation text,
  verified boolean NOT NULL DEFAULT false,
  CHECK (room_a_id <> room_b_id),
  PRIMARY KEY (room_a_id, room_b_id)
);

CREATE TABLE facility.asset_type (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  category text NOT NULL,
  default_width_m numeric(8,3),
  default_depth_m numeric(8,3),
  default_height_m numeric(8,3),
  min_width_m numeric(8,3),
  max_width_m numeric(8,3),
  min_depth_m numeric(8,3),
  max_depth_m numeric(8,3),
  shape text NOT NULL DEFAULT 'rect' CHECK (shape IN ('rect', 'circle', 'icon')),
  icon_key text,
  resizable boolean NOT NULL DEFAULT false,
  rotatable boolean NOT NULL DEFAULT true,
  countable boolean NOT NULL DEFAULT true,
  attributes_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  CHECK (default_width_m IS NULL OR default_width_m > 0),
  CHECK (default_depth_m IS NULL OR default_depth_m > 0),
  CHECK (default_height_m IS NULL OR default_height_m > 0),
  CHECK (min_width_m IS NULL OR min_width_m > 0),
  CHECK (max_width_m IS NULL OR min_width_m IS NULL OR max_width_m >= min_width_m),
  CHECK (min_depth_m IS NULL OR min_depth_m > 0),
  CHECK (max_depth_m IS NULL OR min_depth_m IS NULL OR max_depth_m >= min_depth_m)
);

CREATE TABLE facility.asset (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_type_id uuid NOT NULL REFERENCES facility.asset_type(id),
  room_id uuid NOT NULL REFERENCES facility.room(id),
  code text,
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
  status text NOT NULL DEFAULT 'active',
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  qr_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX asset_room_idx ON facility.asset (room_id, status);

CREATE TABLE facility.asset_placement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL REFERENCES facility.asset(id),
  x numeric(10,3) NOT NULL,
  y numeric(10,3) NOT NULL,
  rotation_deg numeric(7,2) NOT NULL DEFAULT 0,
  width_m numeric(8,3) NOT NULL CHECK (width_m > 0),
  depth_m numeric(8,3) NOT NULL CHECK (depth_m > 0),
  z_order integer NOT NULL DEFAULT 0,
  layout_version_id uuid NOT NULL REFERENCES facility.layout_version(id),
  UNIQUE (asset_id, layout_version_id)
);

CREATE TABLE facility.template_asset (
  template_id uuid NOT NULL REFERENCES facility.room_template(id) ON DELETE CASCADE,
  asset_type_id uuid NOT NULL REFERENCES facility.asset_type(id),
  quantity integer NOT NULL CHECK (quantity > 0),
  pattern jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (template_id, asset_type_id)
);

ALTER TABLE facility.room_type
  ADD COLUMN default_template_id uuid,
  ADD CONSTRAINT room_type_default_template_fk
    FOREIGN KEY (default_template_id) REFERENCES facility.room_template(id)
    DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE facility.app_parameter (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  description text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE facility.room_import_batch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_file text NOT NULL,
  created_by text,
  status text NOT NULL DEFAULT 'staging' CHECK (status IN ('staging', 'confirmed', 'rejected', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE facility.room_import_row (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL REFERENCES facility.room_import_batch(id) ON DELETE CASCADE,
  raw_line text NOT NULL,
  parsed jsonb NOT NULL DEFAULT '{}'::jsonb,
  building_code text,
  floor_level integer,
  room_code text,
  room_type text,
  group_key text,
  position_note text,
  issue text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'rejected'))
);
CREATE INDEX room_import_row_batch_status_idx ON facility.room_import_row (batch_id, status);

CREATE TABLE facility.audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor text NOT NULL,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  correlation_id uuid NOT NULL,
  result text NOT NULL CHECK (result IN ('success', 'rejected', 'failed')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_target_idx ON facility.audit_log (target_type, target_id, occurred_at DESC);
CREATE INDEX audit_log_correlation_idx ON facility.audit_log (correlation_id);

CREATE TABLE facility.inbox_event (
  event_id uuid PRIMARY KEY,
  event_type text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE SCHEMA IF NOT EXISTS report;
CREATE TABLE report.room_asset_reference (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id uuid NOT NULL,
  asset_id uuid,
  report_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX report_room_reference_room_idx ON report.room_asset_reference (room_id);
CREATE INDEX report_room_reference_asset_idx ON report.room_asset_reference (asset_id) WHERE asset_id IS NOT NULL;

CREATE VIEW facility.tile_campus_current AS
SELECT e.id, v.name, v.boundary AS geom
FROM facility.campus e
JOIN facility.campus_version v ON v.campus_id = e.id
WHERE v.valid_to IS NULL;

CREATE VIEW facility.tile_buildings_current AS
SELECT e.id, e.code, e.name, v.building_type AS type, v.status,
       v.floor_count AS num_floors, v.height_m,
       v.floor_count > 0 AND NOT v.is_footprint_only AS extrusion_eligible,
       v.quality_flags, v.is_synthetic, v.footprint AS geom
FROM facility.building e
JOIN facility.building_version v ON v.building_id = e.id
WHERE e.status = 'active' AND v.valid_to IS NULL AND NOT v.is_footprint_only;
CREATE INDEX tile_buildings_current_geom_gix ON facility.building_version USING gist (footprint)
  WHERE valid_to IS NULL AND NOT is_footprint_only;

CREATE VIEW facility.tile_floors_current AS
SELECT f.id, e.id AS building_id, f.level AS floor_number, f.elevation_m,
       v.is_synthetic, v.geom, v.base_height_m, v.top_height_m,
       v.footprint_building_id
FROM facility.floor f
JOIN facility.building e ON e.id = f.building_id AND e.status = 'active'
JOIN facility.floor_version v ON v.floor_id = f.id AND v.valid_to IS NULL
WHERE f.status = 'active' AND v.geom IS NOT NULL;

CREATE VIEW facility.tile_rooms AS
SELECT r.id, r.code, r.name, rt.code AS room_type, r.capacity,
       r.status, f.building_id, f.level AS floor_number, g.geom_4326 AS geom
FROM facility.room r
JOIN facility.room_type rt ON rt.id = r.room_type_id
JOIN facility.floor f ON f.id = r.floor_id AND f.status = 'active'
JOIN facility.building b ON b.id = f.building_id AND b.status = 'active'
JOIN facility.room_geometry g ON g.room_id = r.id AND g.valid_to IS NULL
WHERE r.status = 'active' AND g.geom_4326 IS NOT NULL;
CREATE INDEX tile_rooms_current_geom_gix ON facility.room_geometry USING gist (geom_4326)
  WHERE valid_to IS NULL AND geom_4326 IS NOT NULL;

CREATE VIEW facility.tile_parking_lots_current AS
SELECT p.id, v.name, v.capacity, v.vehicle_type, v.is_synthetic, v.geom
FROM facility.parking_lot p
JOIN facility.parking_lot_version v ON v.parking_lot_id = p.id
WHERE v.valid_to IS NULL;

CREATE VIEW facility.tile_gates_current AS
SELECT g.id, v.name, v.card_required, v.is_synthetic, v.geom
FROM facility.gate g
JOIN facility.gate_version v ON v.gate_id = g.id
WHERE v.valid_to IS NULL;

CREATE FUNCTION facility.versioned_mvt(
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

CREATE FUNCTION facility.tile_buildings(z integer, x integer, y integer, query json)
RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, facility, public
AS $function$ SELECT facility.versioned_mvt('buildings', $1, $2, $3, $4) $function$;
CREATE FUNCTION facility.tile_floors(z integer, x integer, y integer, query json)
RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, facility, public
AS $function$ SELECT facility.versioned_mvt('floors', $1, $2, $3, $4) $function$;
CREATE FUNCTION facility.tile_spaces(z integer, x integer, y integer, query json)
RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, facility, public
AS $function$ SELECT facility.versioned_mvt('spaces', $1, $2, $3, $4) $function$;
CREATE FUNCTION facility.tile_parking_lots(z integer, x integer, y integer, query json)
RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, facility, public
AS $function$ SELECT facility.versioned_mvt('parking_lots', $1, $2, $3, $4) $function$;
CREATE FUNCTION facility.tile_gates(z integer, x integer, y integer, query json)
RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, facility, public
AS $function$ SELECT facility.versioned_mvt('gates', $1, $2, $3, $4) $function$;

REVOKE ALL ON FUNCTION facility.versioned_mvt(text, integer, integer, integer, json) FROM PUBLIC;
REVOKE ALL ON FUNCTION facility.tile_buildings(integer, integer, integer, json) FROM PUBLIC;
REVOKE ALL ON FUNCTION facility.tile_floors(integer, integer, integer, json) FROM PUBLIC;
REVOKE ALL ON FUNCTION facility.tile_spaces(integer, integer, integer, json) FROM PUBLIC;
REVOKE ALL ON FUNCTION facility.tile_parking_lots(integer, integer, integer, json) FROM PUBLIC;
REVOKE ALL ON FUNCTION facility.tile_gates(integer, integer, integer, json) FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'martin_ro') THEN
    GRANT USAGE ON SCHEMA facility TO martin_ro;
    GRANT EXECUTE ON FUNCTION facility.tile_buildings(integer, integer, integer, json) TO martin_ro;
    GRANT EXECUTE ON FUNCTION facility.tile_floors(integer, integer, integer, json) TO martin_ro;
    GRANT EXECUTE ON FUNCTION facility.tile_spaces(integer, integer, integer, json) TO martin_ro;
    GRANT EXECUTE ON FUNCTION facility.tile_parking_lots(integer, integer, integer, json) TO martin_ro;
    GRANT EXECUTE ON FUNCTION facility.tile_gates(integer, integer, integer, json) TO martin_ro;
  END IF;
END
$grants$;
