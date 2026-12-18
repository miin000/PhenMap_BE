CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE facility.dataset_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_name text NOT NULL,
  source_checksum text NOT NULL,
  status text NOT NULL DEFAULT 'loading'
    CHECK (status IN ('loading', 'published', 'retired', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  error_summary text
);
CREATE UNIQUE INDEX dataset_version_one_published_idx
  ON facility.dataset_version ((status)) WHERE status = 'published';
CREATE INDEX dataset_version_checksum_idx
  ON facility.dataset_version (source_checksum, created_at DESC);

CREATE TABLE facility.change_set (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  effective_date date NOT NULL DEFAULT CURRENT_DATE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE facility.campus (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_code text NOT NULL,
  source_fid text NOT NULL,
  UNIQUE (source_code, source_fid)
);
CREATE TABLE facility.campus_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id uuid NOT NULL REFERENCES facility.campus(id) ON DELETE CASCADE,
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  name text NOT NULL,
  boundary geometry(MultiPolygon, 4326) NOT NULL,
  change_set_id uuid REFERENCES facility.change_set(id),
  UNIQUE (campus_id, dataset_version_id),
  CHECK (ST_SRID(boundary) = 4326 AND ST_IsValid(boundary))
);
CREATE INDEX campus_version_boundary_gix ON facility.campus_version USING gist (boundary);

CREATE TABLE facility.building (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id uuid NOT NULL REFERENCES facility.campus(id),
  uid text NOT NULL UNIQUE,
  source_code text NOT NULL,
  source_fid text NOT NULL,
  UNIQUE (source_code, source_fid)
);
CREATE TABLE facility.building_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  building_id uuid NOT NULL REFERENCES facility.building(id) ON DELETE CASCADE,
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  name text NOT NULL,
  code text NOT NULL,
  building_type text,
  status text,
  footprint geometry(MultiPolygon, 4326) NOT NULL,
  num_floors integer NOT NULL CHECK (num_floors > 0),
  floor_height_m numeric(7,2),
  height_m numeric(7,2) CHECK (height_m IS NULL OR height_m > 0),
  extrusion_eligible boolean NOT NULL DEFAULT false,
  quality_flags text[] NOT NULL DEFAULT '{}',
  source_attributes jsonb NOT NULL DEFAULT '{}',
  is_synthetic boolean NOT NULL DEFAULT false,
  change_set_id uuid REFERENCES facility.change_set(id),
  UNIQUE (building_id, dataset_version_id),
  CHECK (ST_SRID(footprint) = 4326 AND ST_IsValid(footprint)),
  CHECK (NOT extrusion_eligible OR height_m IS NOT NULL)
);
CREATE INDEX building_version_footprint_gix ON facility.building_version USING gist (footprint);
CREATE INDEX building_version_dataset_idx ON facility.building_version (dataset_version_id, code);

CREATE TABLE facility.floor (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  building_id uuid NOT NULL REFERENCES facility.building(id) ON DELETE CASCADE,
  floor_number integer NOT NULL,
  UNIQUE (building_id, floor_number)
);
CREATE TABLE facility.floor_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  floor_id uuid NOT NULL REFERENCES facility.floor(id) ON DELETE CASCADE,
  building_version_id uuid NOT NULL REFERENCES facility.building_version(id) ON DELETE CASCADE,
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  elevation_m numeric(8,2) NOT NULL DEFAULT 0,
  geom geometry(MultiPolygon, 4326),
  source_attributes jsonb NOT NULL DEFAULT '{}',
  is_synthetic boolean NOT NULL DEFAULT false,
  change_set_id uuid REFERENCES facility.change_set(id),
  UNIQUE (floor_id, dataset_version_id),
  CHECK (geom IS NULL OR (ST_SRID(geom) = 4326 AND ST_IsValid(geom)))
);
CREATE INDEX floor_version_geom_gix ON facility.floor_version USING gist (geom) WHERE geom IS NOT NULL;
CREATE INDEX floor_version_dataset_idx ON facility.floor_version (dataset_version_id, building_version_id);

CREATE TABLE facility.space (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  uid text UNIQUE,
  source_code text,
  source_fid text,
  CHECK ((source_code IS NULL) = (source_fid IS NULL))
);
CREATE UNIQUE INDEX space_source_key_idx ON facility.space (source_code, source_fid)
  WHERE source_code IS NOT NULL AND source_fid IS NOT NULL;
CREATE TABLE facility.space_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id uuid NOT NULL REFERENCES facility.space(id) ON DELETE CASCADE,
  floor_id uuid NOT NULL REFERENCES facility.floor(id),
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  code text,
  name text NOT NULL,
  space_type text NOT NULL,
  geom geometry(MultiPolygon, 4326) NOT NULL,
  capacity integer CHECK (capacity IS NULL OR capacity >= 0),
  source_attributes jsonb NOT NULL DEFAULT '{}',
  is_synthetic boolean NOT NULL DEFAULT false,
  change_set_id uuid REFERENCES facility.change_set(id),
  UNIQUE (space_id, dataset_version_id),
  CHECK (ST_SRID(geom) = 4326 AND ST_IsValid(geom))
);
CREATE INDEX space_version_geom_gix ON facility.space_version USING gist (geom);
CREATE INDEX space_version_floor_idx ON facility.space_version (dataset_version_id, floor_id, space_type);

CREATE TABLE facility.parking_lot (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id uuid NOT NULL REFERENCES facility.campus(id),
  uid text NOT NULL UNIQUE,
  source_code text NOT NULL,
  source_fid text NOT NULL,
  UNIQUE (source_code, source_fid)
);
CREATE TABLE facility.parking_lot_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parking_lot_id uuid NOT NULL REFERENCES facility.parking_lot(id) ON DELETE CASCADE,
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  name text NOT NULL,
  capacity integer CHECK (capacity IS NULL OR capacity >= 0),
  vehicle_type text NOT NULL CHECK (vehicle_type IN ('motorbike', 'car', 'bicycle', 'mixed')),
  geom geometry(MultiPolygon, 4326) NOT NULL,
  source_attributes jsonb NOT NULL DEFAULT '{}',
  is_synthetic boolean NOT NULL DEFAULT false,
  change_set_id uuid REFERENCES facility.change_set(id),
  UNIQUE (parking_lot_id, dataset_version_id),
  CHECK (ST_SRID(geom) = 4326 AND ST_IsValid(geom))
);
CREATE INDEX parking_lot_version_geom_gix ON facility.parking_lot_version USING gist (geom);

CREATE TABLE facility.gate (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id uuid NOT NULL REFERENCES facility.campus(id),
  uid text UNIQUE,
  source_code text,
  source_fid text,
  CHECK ((source_code IS NULL) = (source_fid IS NULL))
);
CREATE UNIQUE INDEX gate_source_key_idx ON facility.gate (source_code, source_fid)
  WHERE source_code IS NOT NULL AND source_fid IS NOT NULL;
CREATE TABLE facility.gate_version (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gate_id uuid NOT NULL REFERENCES facility.gate(id) ON DELETE CASCADE,
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  name text NOT NULL,
  card_required boolean NOT NULL DEFAULT false,
  geom geometry(Point, 4326) NOT NULL,
  source_attributes jsonb NOT NULL DEFAULT '{}',
  is_synthetic boolean NOT NULL DEFAULT false,
  change_set_id uuid REFERENCES facility.change_set(id),
  UNIQUE (gate_id, dataset_version_id),
  CHECK (ST_SRID(geom) = 4326 AND ST_IsValid(geom))
);
CREATE INDEX gate_version_geom_gix ON facility.gate_version USING gist (geom);

CREATE VIEW facility.tile_buildings AS
SELECT e.id, b.code, b.name, b.building_type AS type, b.status, b.num_floors,
       b.height_m, b.extrusion_eligible, b.quality_flags, b.is_synthetic, b.footprint AS geom
FROM facility.building_version b
JOIN facility.building e ON e.id = b.building_id
JOIN facility.dataset_version d ON d.id = b.dataset_version_id AND d.status = 'published';

CREATE VIEW facility.tile_floors AS
SELECT f.id, e.id AS building_id, f.floor_number, v.elevation_m, v.is_synthetic, v.geom
FROM facility.floor f
JOIN facility.building e ON e.id = f.building_id
JOIN facility.floor_version v ON v.floor_id = f.id
JOIN facility.building_version bv ON bv.id = v.building_version_id
JOIN facility.dataset_version d ON d.id = v.dataset_version_id AND d.status = 'published'
  AND bv.dataset_version_id = d.id
WHERE v.geom IS NOT NULL;

CREATE VIEW facility.tile_spaces AS
SELECT s.id, 'space'::text AS kind, v.name, v.space_type,
       f.building_id, f.floor_number, v.is_synthetic, v.geom
FROM facility.space s
JOIN facility.space_version v ON v.space_id = s.id
JOIN facility.floor f ON f.id = v.floor_id
JOIN facility.floor_version fv ON fv.floor_id = f.id
  AND fv.dataset_version_id = v.dataset_version_id
JOIN facility.dataset_version d ON d.id = v.dataset_version_id AND d.status = 'published';

CREATE VIEW facility.tile_parking_lots AS
SELECT p.id, v.name, v.capacity, v.vehicle_type, v.is_synthetic, v.geom
FROM facility.parking_lot p
JOIN facility.parking_lot_version v ON v.parking_lot_id = p.id
JOIN facility.dataset_version d ON d.id = v.dataset_version_id AND d.status = 'published';

CREATE VIEW facility.tile_gates AS
SELECT g.id, v.name, v.card_required, v.is_synthetic, v.geom
FROM facility.gate g
JOIN facility.gate_version v ON v.gate_id = g.id
JOIN facility.dataset_version d ON d.id = v.dataset_version_id AND d.status = 'published';
