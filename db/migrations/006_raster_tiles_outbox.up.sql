ALTER TABLE facility.dataset_version
  ADD COLUMN version text;

UPDATE facility.dataset_version
SET version = id::text
WHERE version IS NULL;

ALTER TABLE facility.dataset_version
  ALTER COLUMN version SET NOT NULL,
  ADD CONSTRAINT dataset_version_version_unique UNIQUE (version),
  ADD COLUMN change_set_id uuid REFERENCES facility.change_set(id);

CREATE TABLE facility.tile_set25d (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  azimuth_deg smallint NOT NULL CHECK (azimuth_deg >= 0 AND azimuth_deg < 360),
  elevation_deg smallint NOT NULL CHECK (elevation_deg > 0 AND elevation_deg < 90),
  resolution_m numeric(8,3) NOT NULL CHECK (resolution_m > 0),
  minzoom smallint NOT NULL CHECK (minzoom >= 0),
  maxzoom smallint NOT NULL CHECK (maxzoom >= minzoom AND maxzoom <= 22),
  storage_prefix text NOT NULL CHECK (storage_prefix <> ''),
  bbox geometry(Polygon, 4326) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dataset_version_id, azimuth_deg, elevation_deg),
  CHECK (ST_SRID(bbox) = 4326 AND ST_IsValid(bbox))
);
CREATE INDEX tile_set25d_bbox_gix ON facility.tile_set25d USING gist (bbox);
CREATE INDEX tile_set25d_version_idx ON facility.tile_set25d (dataset_version_id, azimuth_deg);

CREATE TABLE facility.render_job (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_version_id uuid NOT NULL REFERENCES facility.dataset_version(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  params jsonb NOT NULL DEFAULT '{}',
  started_at timestamptz,
  finished_at timestamptz,
  log_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at)
);
CREATE INDEX render_job_version_idx ON facility.render_job (dataset_version_id, created_at DESC);

CREATE TABLE facility.outbox_event (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  correlation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  aggregate_id uuid NOT NULL,
  aggregate_version bigint NOT NULL CHECK (aggregate_version > 0),
  schema_version integer NOT NULL CHECK (schema_version > 0),
  payload jsonb NOT NULL,
  published_at timestamptz,
  UNIQUE (event_type, aggregate_id, aggregate_version)
);
CREATE INDEX outbox_event_pending_idx ON facility.outbox_event (occurred_at, event_id)
  WHERE published_at IS NULL;
