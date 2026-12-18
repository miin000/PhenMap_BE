import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import type { Pool, QueryResultRow } from 'pg';
import { FACILITY_DB } from './database.js';
import { readMilliseconds, readRetryDelays } from '../configuration/runtime-settings.js';
import { classifyDatabaseFailure } from './database-errors.js';
import { getCorrelationId } from './request-context.js';

type SearchQuery = {
  q?: string;
  type?: string;
  bbox?: string;
  limit?: string;
  cursor?: string;
  building_id?: string;
  floor?: string;
};
type Bounds = [number, number, number, number];
type ActiveDataset = { id: string; published_at: string };
type FeatureRow = QueryResultRow & { id: string; geom: unknown; properties: Record<string, unknown> };

const MVT_QUERIES: Record<string, string> = {
  buildings: `
    WITH bounds AS (SELECT ST_TileEnvelope($3,$4,$5) AS geom), mvt_rows AS (
      SELECT e.id::text AS id, v.code, v.name, v.building_type AS type, v.status, v.num_floors,
        v.height_m::double precision AS height_m, v.extrusion_eligible, v.is_synthetic,
        ST_AsMVTGeom(ST_Transform(v.footprint,3857),bounds.geom,4096,64,true) AS geom
      FROM facility.building_version v JOIN facility.building e ON e.id=v.building_id CROSS JOIN bounds
      WHERE v.dataset_version_id=$2 AND NOT v.is_footprint_only
        AND ST_Intersects(ST_Transform(v.footprint,3857),bounds.geom)
    ) SELECT COALESCE(ST_AsMVT(mvt_rows,$1,4096,'geom'), '\\x'::bytea) AS tile
      FROM mvt_rows WHERE geom IS NOT NULL`,
  floors: `
    WITH bounds AS (SELECT ST_TileEnvelope($3,$4,$5) AS geom), mvt_rows AS (
      SELECT f.id::text AS id, f.building_id::text AS building_id, f.floor_number,
        v.base_height_m::double precision AS base_height_m, v.top_height_m::double precision AS top_height_m,
        v.is_synthetic, ST_AsMVTGeom(ST_Transform(v.geom,3857),bounds.geom,4096,64,true) AS geom
      FROM facility.floor f JOIN facility.floor_version v ON v.floor_id=f.id CROSS JOIN bounds
      WHERE v.dataset_version_id=$2 AND NOT v.is_synthetic AND v.geom IS NOT NULL
        AND v.base_height_m IS NOT NULL AND v.top_height_m IS NOT NULL
        AND ST_Intersects(ST_Transform(v.geom,3857),bounds.geom)
    ) SELECT COALESCE(ST_AsMVT(mvt_rows,$1,4096,'geom'), '\\x'::bytea) AS tile
      FROM mvt_rows WHERE geom IS NOT NULL`,
  spaces: `
    WITH bounds AS (SELECT ST_TileEnvelope($3,$4,$5) AS geom), mvt_rows AS (
      SELECT s.id::text AS id, 'space'::text AS kind, v.name, v.space_type,
        f.building_id::text AS building_id, f.floor_number, v.is_synthetic,
        ST_AsMVTGeom(ST_Transform(v.geom,3857),bounds.geom,4096,64,true) AS geom
      FROM facility.space s JOIN facility.space_version v ON v.space_id=s.id
      JOIN facility.floor f ON f.id=v.floor_id CROSS JOIN bounds
      WHERE v.dataset_version_id=$2 AND ST_Intersects(ST_Transform(v.geom,3857),bounds.geom)
    ) SELECT COALESCE(ST_AsMVT(mvt_rows,$1,4096,'geom'), '\\x'::bytea) AS tile
      FROM mvt_rows WHERE geom IS NOT NULL`,
  parking_lots: `
    WITH bounds AS (SELECT ST_TileEnvelope($3,$4,$5) AS geom), mvt_rows AS (
      SELECT p.id::text AS id, v.name, v.capacity, v.vehicle_type, v.is_synthetic,
        ST_AsMVTGeom(ST_Transform(v.geom,3857),bounds.geom,4096,64,true) AS geom
      FROM facility.parking_lot p JOIN facility.parking_lot_version v ON v.parking_lot_id=p.id CROSS JOIN bounds
      WHERE v.dataset_version_id=$2 AND ST_Intersects(ST_Transform(v.geom,3857),bounds.geom)
    ) SELECT COALESCE(ST_AsMVT(mvt_rows,$1,4096,'geom'), '\\x'::bytea) AS tile
      FROM mvt_rows WHERE geom IS NOT NULL`,
  gates: `
    WITH bounds AS (SELECT ST_TileEnvelope($3,$4,$5) AS geom), mvt_rows AS (
      SELECT g.id::text AS id, v.name, v.card_required, v.is_synthetic,
        ST_AsMVTGeom(ST_Transform(v.geom,3857),bounds.geom,4096,64,true) AS geom
      FROM facility.gate g JOIN facility.gate_version v ON v.gate_id=g.id CROSS JOIN bounds
      WHERE v.dataset_version_id=$2 AND ST_Intersects(ST_Transform(v.geom,3857),bounds.geom)
    ) SELECT COALESCE(ST_AsMVT(mvt_rows,$1,4096,'geom'), '\\x'::bytea) AS tile
      FROM mvt_rows WHERE geom IS NOT NULL`,
  rooms: `
    WITH bounds AS (SELECT ST_TileEnvelope($3,$4,$5) AS geom), mvt_rows AS (
      SELECT s.room_id::text AS id,s.room_code AS code,s.room_name AS name,s.room_type_code AS room_type,
        s.room_type_color AS room_color,s.capacity,s.room_status AS status,s.floor_id::text AS floor_id,
        s.building_id::text AS building_id,f.level AS floor_number,s.is_synthetic,s.position_note,
        ST_AsMVTGeom(ST_Transform(s.geom_4326,3857),bounds.geom,4096,64,true) AS geom
      FROM facility.room_geometry_snapshot s JOIN facility.floor f ON f.id=s.floor_id CROSS JOIN bounds
      WHERE s.dataset_version_id=$2 AND s.room_status='active'
        AND ST_Intersects(ST_Transform(s.geom_4326,3857),bounds.geom)
    ) SELECT COALESCE(ST_AsMVT(mvt_rows,$1,4096,'geom'), '\\x'::bytea) AS tile
      FROM mvt_rows WHERE geom IS NOT NULL`,
};

const TILE_LAYERS = [
  { id: 'buildings', label: 'Tòa nhà', geometry_type: 'MultiPolygon', view: 'tile_buildings' },
  { id: 'floors', label: 'Tầng', geometry_type: 'MultiPolygon', view: 'tile_floors' },
  { id: 'spaces', label: 'Không gian', geometry_type: 'MultiPolygon', view: 'tile_spaces' },
  { id: 'parking_lots', label: 'Bãi đỗ xe', geometry_type: 'MultiPolygon', view: 'tile_parking_lots' },
  { id: 'gates', label: 'Cổng', geometry_type: 'Point', view: 'tile_gates' },
  { id: 'rooms', label: 'Phòng', geometry_type: 'Polygon', view: 'room_geometry_snapshot' },
] as const;

@Injectable()
export class FacilityMapService implements OnModuleDestroy {
  private readonly logger = new Logger(FacilityMapService.name);

  constructor(
    @Inject(FACILITY_DB) private readonly db: Pool,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async onModuleDestroy() {
    await this.db.end().catch(() => undefined);
  }

  async getMeta() {
    const active = await this.activeDataset();
    try {
      const result = await this.db.query<{ campus_id: string; bounds: Bounds | null; center: [number, number] | null }>(`
        SELECT min(campus_id::text)::uuid campus_id,
        CASE WHEN COUNT(*) = 0 THEN NULL ELSE ARRAY[
          ST_XMin(ST_Extent(boundary)::box3d), ST_YMin(ST_Extent(boundary)::box3d),
          ST_XMax(ST_Extent(boundary)::box3d), ST_YMax(ST_Extent(boundary)::box3d)
        ]::float8[] END AS bounds,
        CASE WHEN COUNT(*) = 0 THEN NULL ELSE ARRAY[
          ST_X(ST_Centroid(ST_Collect(boundary))), ST_Y(ST_Centroid(ST_Collect(boundary)))
        ]::float8[] END AS center
        FROM facility.campus_version WHERE dataset_version_id=$1`, [active.id]);
      return {
        dataset_version: active.id,
        published_at: active.published_at,
        campus: { id: result.rows[0]?.campus_id, bounds: result.rows[0]?.bounds, center: result.rows[0]?.center },
        defaults: { zoom: 16, pitch: 0 },
      };
    } catch (error) {
      this.rethrow(error);
    }
  }

  async getReadiness() {
    const active = await this.activeDataset();
    return {
      status: 'ready' as const,
      dataset_published: true,
      dataset_version: active.id,
      recovered_from_cold_start: active.recoveredFromColdStart,
    };
  }

  async getLayers(activeDataset?: ActiveDataset) {
    const active = activeDataset ?? await this.activeDataset();
    try {
      const counts = await this.db.query<{ id: string; count: number; min_floor?: number | null; max_floor?: number | null; synthetic: boolean }>(`
        SELECT id, count, min_floor, max_floor, synthetic FROM (
          SELECT 'buildings'::text id, count(*)::integer count, NULL::integer min_floor, NULL::integer max_floor,
                 coalesce(bool_or(is_synthetic),false) synthetic FROM facility.tile_buildings_current
          UNION ALL SELECT 'floors', count(*)::integer, min(floor_number), max(floor_number), coalesce(bool_or(is_synthetic),false) FROM facility.tile_floors_current
          UNION ALL SELECT 'spaces', count(*)::integer, min(floor_number), max(floor_number), coalesce(bool_or(is_synthetic),false) FROM facility.tile_spaces
          UNION ALL SELECT 'parking_lots', count(*)::integer, NULL::integer, NULL::integer, coalesce(bool_or(is_synthetic),false) FROM facility.tile_parking_lots_current
          UNION ALL SELECT 'gates', count(*)::integer, NULL::integer, NULL::integer, coalesce(bool_or(is_synthetic),false) FROM facility.tile_gates_current
          UNION ALL SELECT 'rooms', count(*)::integer, min(f.level), max(f.level), coalesce(bool_or(s.is_synthetic),false)
            FROM facility.room_geometry_snapshot s JOIN facility.floor f ON f.id=s.floor_id
            JOIN facility.dataset_version d ON d.id=s.dataset_version_id AND d.status='published'
            WHERE s.room_status='active'
        ) counts`, []);
      const byId = new Map(counts.rows.map((row) => [row.id, row]));
      const tileApi = (process.env.MAP_TILE_API_PUBLIC_URL ?? 'http://localhost:3001/api/v1').replace(/\/$/, '');
      return TILE_LAYERS.map((layer) => {
          const row = byId.get(layer.id)!;
          return {
            id: layer.id, label: layer.label, geometry_type: layer.geometry_type,
            feature_count: row.count, is_synthetic: row.synthetic,
            ...(row.min_floor != null ? { min_floor: row.min_floor, max_floor: row.max_floor } : {}),
            tile_url: `${tileApi}/tiles/${layer.id}/${active.id}/{z}/{x}/{y}.pbf`,
          };
      });
    } catch (error) {
      this.rethrow(error);
    }
  }

  async getMapConfig() {
    const active = await this.activeDataset();
    try {
      const [layers, tileSets] = await Promise.all([
        this.getLayers(active),
        this.db.query<{
          id: string;
          azimuth_deg: number;
          elevation_deg: number;
          resolution_m: number;
          minzoom: number;
          maxzoom: number;
          storage_prefix: string;
          bounds: Bounds | null;
        }>(`
          SELECT id, azimuth_deg, elevation_deg, resolution_m, minzoom, maxzoom, storage_prefix,
            ARRAY[
              ST_XMin(ST_Extent(bbox)::box3d), ST_YMin(ST_Extent(bbox)::box3d),
              ST_XMax(ST_Extent(bbox)::box3d), ST_YMax(ST_Extent(bbox)::box3d)
            ]::float8[] AS bounds
          FROM facility.tile_set25d
          WHERE dataset_version_id=$1
          GROUP BY id, azimuth_deg, elevation_deg, resolution_m, minzoom, maxzoom, storage_prefix
          ORDER BY azimuth_deg, elevation_deg`, [active.id]),
      ]);
      const publicTiles = (process.env.RASTER_TILES_PUBLIC_URL ?? 'http://localhost:9000/tiles25d').replace(/\/+$/, '');
      return {
        dataset_version: active.id,
        tiles: Object.fromEntries(layers.map((layer) => [layer.id, layer.tile_url])),
        tileset25d: tileSets.rows.map((tileSet) => ({
          ...tileSet,
          tile_url: `${publicTiles}/${tileSet.storage_prefix}/{z}/{x}/{y}.png`,
        })),
      };
    } catch (error) {
      this.rethrow(error);
    }
  }

  async getVersionedTile(layer: string, datasetVersion: string, zoom: string, column: string, row: string): Promise<Buffer> {
    if (!MVT_QUERIES[layer]) throw new NotFoundException('Map tile layer not found.');
    this.assertUuid(datasetVersion, 'datasetVersion');
    const z = this.parseTileCoordinate(zoom, 'z');
    const x = this.parseTileCoordinate(column, 'x');
    const y = this.parseTileCoordinate(row, 'y');
    if (z > 22 || x >= 2 ** z || y >= 2 ** z) {
      throw new BadRequestException('Tile coordinates are outside the XYZ Web Mercator range.');
    }
    try {
      const version = await this.db.query<{ status: string }>(
        `SELECT status FROM facility.dataset_version WHERE id=$1 AND status IN ('published','retired')`,
        [datasetVersion],
      );
      if (!version.rowCount) throw new NotFoundException('Dataset version not found.');
      const martinBase = (process.env.MARTIN_INTERNAL_URL ?? 'http://localhost:3002').replace(/\/+$/, '');
      const tileUrl = `${martinBase}/${layer}/${z}/${x}/${y}?dataset_version=${encodeURIComponent(datasetVersion)}`;
      const response = await fetch(tileUrl, { signal: AbortSignal.timeout(10_000) });
      if (response.status === 404) throw new NotFoundException('Martin did not find the published tile source.');
      if (!response.ok) throw new ServiceUnavailableException(`Martin returned HTTP ${response.status} for the map tile.`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof BadRequestException || error instanceof ServiceUnavailableException) throw error;
      this.rethrow(error);
    }
  }

  async getBuildings(query: SearchQuery) {
    const { limit, after, bbox } = this.parseQuery(query);
    const active = await this.activeDataset();
    const values: unknown[] = [active.id];
    const conditions = ["v.dataset_version_id=$1", "e.status='active'", "COALESCE(v.status,'active')<>'archived'", 'NOT v.is_footprint_only'];
    if (query.q?.trim()) {
      values.push(`%${query.q.trim()}%`);
      conditions.push(`(v.name ILIKE $${values.length} OR v.code ILIKE $${values.length} OR coalesce(v.building_type,'') ILIKE $${values.length})`);
    }
    if (query.type) { values.push(query.type); conditions.push(`v.building_type=$${values.length}`); }
    if (bbox) { values.push(...bbox); const n = values.length - 3; conditions.push(`ST_Intersects(v.footprint, ST_MakeEnvelope($${n},$${n + 1},$${n + 2},$${n + 3},4326))`); }
    const where = conditions.join(' AND ');
    try {
      const count = await this.db.query<{ total: number }>(`SELECT count(*)::integer total
        FROM facility.building_version v JOIN facility.building e ON e.id=v.building_id WHERE ${where}`, values);
      const pageValues = [...values, limit + 1];
      const pageConditions = [...conditions];
      if (after) { pageValues.push(after); pageConditions.push(`e.id > $${pageValues.length}`); }
      const rows = await this.db.query<FeatureRow>(`
        SELECT e.id, ST_AsGeoJSON(v.footprint)::jsonb geom,
          jsonb_build_object('id',e.id,'campus_id',e.campus_id,'code',v.code,'source_code',e.source_code,'source_fid',e.source_fid,
            'source',jsonb_build_object('source_code',e.source_code,'source_fid',e.source_fid),'name',v.name,'type',v.building_type,
            'status',v.status,'num_floors',v.num_floors,'height_m',v.height_m,
            'extrusion_eligible',v.extrusion_eligible,'quality_flags',v.quality_flags,'is_synthetic',v.is_synthetic) properties
        FROM facility.building_version v JOIN facility.building e ON e.id=v.building_id
        WHERE ${pageConditions.join(' AND ')} ORDER BY e.id LIMIT $${pageValues.length}`,
      pageValues);
      return this.featurePage(rows.rows, limit, Number(count.rows[0]?.total ?? 0));
    } catch (error) { this.rethrow(error); }
  }

  async getFloors(buildingId: string) {
    this.assertUuid(buildingId, 'buildingId');
    const active = await this.activeDataset();
    try {
      const exists = await this.db.query(`SELECT 1 FROM facility.building_version WHERE building_id=$1 AND dataset_version_id=$2`, [buildingId, active.id]);
      if (!exists.rowCount) throw new NotFoundException('Building not found.');
      const rows = await this.db.query(`
        SELECT f.id, f.building_id, f.floor_number, v.elevation_m,
          (SELECT count(*)::integer FROM facility.space_version s WHERE s.floor_id=f.id AND s.dataset_version_id=$2) space_count,
          coalesce((SELECT array_agg(DISTINCT s.space_type ORDER BY s.space_type)
            FROM facility.space_version s WHERE s.floor_id=f.id AND s.dataset_version_id=$2), ARRAY[]::text[]) space_types,
          coalesce((SELECT bool_and(s.is_synthetic)
            FROM facility.space_version s WHERE s.floor_id=f.id AND s.dataset_version_id=$2), false) spaces_synthetic,
          v.is_synthetic
        FROM facility.floor f JOIN facility.floor_version v ON v.floor_id=f.id AND v.dataset_version_id=$2
        WHERE f.building_id=$1 AND f.status='active' ORDER BY f.floor_number`, [buildingId, active.id]);
      return rows.rows;
    } catch (error) { this.rethrow(error); }
  }

  async getFacilities(query: SearchQuery) {
    const { limit, after, bbox } = this.parseQuery(query);
    const kind = query.type;
    const supported = ['space', 'parking_lot', 'gate'];
    if (kind && !supported.includes(kind)) throw new BadRequestException('type must be space, parking_lot, or gate.');
    if (query.building_id) this.assertUuid(query.building_id, 'building_id');
    if (query.floor != null && (!Number.isInteger(Number(query.floor)) || Number(query.floor) < 0)) {
      throw new BadRequestException('floor must be a non-negative integer.');
    }
    const active = await this.activeDataset();
    const values: unknown[] = [active.id];
    const terms: string[] = [];
    if (query.q?.trim()) { values.push(`%${query.q.trim()}%`); terms.push(`(name ILIKE $${values.length} OR coalesce(code,'') ILIKE $${values.length})`); }
    if (query.building_id) { values.push(query.building_id); terms.push(`building_id=$${values.length}`); }
    if (query.floor != null) { values.push(Number(query.floor)); terms.push(`floor_number=$${values.length}`); }
    if (bbox) { values.push(...bbox); const n = values.length - 3; terms.push(`ST_Intersects(shape,ST_MakeEnvelope($${n},$${n + 1},$${n + 2},$${n + 3},4326))`); }
    const selected = kind ? [kind] : supported;
    const unions = selected.map((table) => this.facilitySelect(table)).join(' UNION ALL ');
    const where = terms.length ? `WHERE ${terms.join(' AND ')}` : '';
    try {
      const count = await this.db.query<{ total: number }>(`SELECT count(*)::integer total FROM (${unions}) features ${where}`, values);
      const pageValues = [...values, limit + 1];
      const pageWhere = [...terms];
      if (after) { pageValues.push(after); pageWhere.push(`id > $${pageValues.length}`); }
      const rows = await this.db.query<FeatureRow>(`SELECT id, geom, properties FROM (${unions}) features ${pageWhere.length ? `WHERE ${pageWhere.join(' AND ')}` : ''} ORDER BY id LIMIT $${pageValues.length}`, pageValues);
      return this.featurePage(rows.rows, limit, Number(count.rows[0]?.total ?? 0));
    } catch (error) { this.rethrow(error); }
  }

  async getFacility(id: string) {
    this.assertUuid(id, 'facilityId');
    const active = await this.activeDataset();
    const cacheKey = `facility-detail:${active.id}:${id}`;
    const cached = await this.cache.get<Record<string, unknown>>(cacheKey)
      .catch(() => undefined);
    if (cached) return cached;
    const unions = [this.buildingSelect(), ...['space', 'parking_lot', 'gate'].map((table) => this.facilitySelect(table))].join(' UNION ALL ');
    try {
      const row = await this.db.query<FeatureRow>(`SELECT id,geom,properties FROM (${unions}) f WHERE id=$2 LIMIT 1`, [active.id, id]);
      if (!row.rowCount) throw new NotFoundException('Facility not found.');
      const feature = this.toFeature(row.rows[0]!);
      await this.cache.set(cacheKey, feature, readMilliseconds('FACILITY_CACHE_TTL_MS', 60_000, true)).catch(() => undefined);
      return feature;
    } catch (error) { this.rethrow(error); }
  }

  private facilitySelect(table: string) {
    if (table === 'space') return `SELECT s.id, v.name, v.code, f.building_id, f.floor_number, v.geom shape, ST_AsGeoJSON(v.geom)::jsonb geom,
      jsonb_build_object('id',s.id,'kind','space','code',v.code,'name',v.name,'type',v.space_type,
        'campus_id',be.campus_id,
        'building_id',f.building_id,'building_code',b.code,'floor_id',f.id,'floor_number',f.floor_number,
        'capacity',v.capacity,'is_synthetic',v.is_synthetic,'source',jsonb_build_object('source_code',s.source_code,'source_fid',s.source_fid)) properties
      FROM facility.space s JOIN facility.space_version v ON v.space_id=s.id
      JOIN facility.floor f ON f.id=v.floor_id JOIN facility.building_version b ON b.building_id=f.building_id AND b.dataset_version_id=v.dataset_version_id
      JOIN facility.building be ON be.id=f.building_id
      WHERE v.dataset_version_id=$1`;
    if (table === 'parking_lot') return `SELECT p.id, v.name, NULL::text code, NULL::uuid building_id, NULL::integer floor_number, v.geom shape, ST_AsGeoJSON(v.geom)::jsonb geom,
      jsonb_build_object('id',p.id,'campus_id',p.campus_id,'kind','parking_lot','name',v.name,'type',v.vehicle_type,'capacity',v.capacity,
        'is_synthetic',v.is_synthetic,'source',jsonb_build_object('source_code',p.source_code,'source_fid',p.source_fid)) properties
      FROM facility.parking_lot p JOIN facility.parking_lot_version v ON v.parking_lot_id=p.id WHERE v.dataset_version_id=$1`;
    return `SELECT g.id, v.name, NULL::text code, NULL::uuid building_id, NULL::integer floor_number, v.geom shape, ST_AsGeoJSON(v.geom)::jsonb geom,
      jsonb_build_object('id',g.id,'campus_id',g.campus_id,'kind','gate','name',v.name,'type','gate','card_required',v.card_required,
        'is_synthetic',v.is_synthetic,'source',jsonb_build_object('source_code',g.source_code,'source_fid',g.source_fid)) properties
      FROM facility.gate g JOIN facility.gate_version v ON v.gate_id=g.id WHERE v.dataset_version_id=$1`;
  }

  private buildingSelect() {
    return `SELECT e.id, v.name, v.code, e.id AS building_id, NULL::integer floor_number,
      v.footprint shape, ST_AsGeoJSON(v.footprint)::jsonb geom,
      jsonb_build_object('id',e.id,'campus_id',e.campus_id,'kind','building','code',v.code,'source_code',e.source_code,'source_fid',e.source_fid,
        'source',jsonb_build_object('source_code',e.source_code,'source_fid',e.source_fid),'name',v.name,
        'type',v.building_type,'status',v.status,'num_floors',v.num_floors,'height_m',v.height_m,
        'extrusion_eligible',v.extrusion_eligible,'quality_flags',v.quality_flags,'is_synthetic',v.is_synthetic) properties
      FROM facility.building e JOIN facility.building_version v ON v.building_id=e.id
      WHERE v.dataset_version_id=$1 AND NOT v.is_footprint_only`;
  }

  private async activeDataset(): Promise<ActiveDataset & { recoveredFromColdStart: boolean }> {
    const retryDelays = readRetryDelays('FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS', [200, 500]);
    try {
      let lastError: unknown;
      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        try {
          const result = await this.db.query<ActiveDataset>(`SELECT id, published_at FROM facility.dataset_version WHERE status='published' LIMIT 1`);
          if (!result.rowCount) throw this.unavailable();
          const previousFailure = attempt > 0 ? classifyDatabaseFailure(lastError) : undefined;
          if (previousFailure) {
            this.logger.warn(JSON.stringify({
              event: previousFailure.category === 'cold_start'
                ? 'database_cold_start_recovered'
                : 'database_transient_failure_recovered',
              correlation_id: getCorrelationId(),
              previous_error_code: previousFailure.code,
              previous_error_category: previousFailure.category,
              attempts: attempt + 1,
            }));
          }
          return {
            ...result.rows[0]!,
            recoveredFromColdStart: previousFailure?.category === 'cold_start',
          };
        } catch (error) {
          if (error instanceof ServiceUnavailableException) throw error;
          lastError = error;
          if (classifyDatabaseFailure(error).category === 'authentication') break;
          if (attempt < retryDelays.length) await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
        }
      }
      this.rethrow(lastError);
    } catch (error) { this.rethrow(error); }
  }

  private parseQuery(query: SearchQuery) {
    const limit = query.limit == null ? 50 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BadRequestException('limit must be an integer from 1 to 200.');
    let after: string | undefined;
    if (query.cursor) {
      try { after = Buffer.from(query.cursor, 'base64url').toString('utf8'); } catch { throw new BadRequestException('cursor is invalid.'); }
      this.assertUuid(after, 'cursor');
    }
    return { limit, after, bbox: query.bbox ? this.parseBounds(query.bbox) : undefined };
  }

  private parseBounds(text: string): Bounds {
    const bounds = text.split(',').map(Number);
    if (bounds.length !== 4 || bounds.some((n) => !Number.isFinite(n))) throw new BadRequestException('bbox must be west,south,east,north.');
    const [west, south, east, north] = bounds as Bounds;
    if (west < -180 || east > 180 || south < -90 || north > 90 || west >= east || south >= north) {
      throw new BadRequestException('bbox must be a valid WGS84 extent with west < east and south < north.');
    }
    return bounds as Bounds;
  }

  private assertUuid(id: string, name: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      throw new BadRequestException(`${name} must be a UUID.`);
    }
  }

  private parseTileCoordinate(value: string, name: string): number {
    if (!/^\d+$/.test(value)) throw new BadRequestException(`${name} must be a non-negative integer.`);
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new BadRequestException(`${name} must be a non-negative integer.`);
    return number;
  }

  private featurePage(rows: FeatureRow[], limit: number, total: number) {
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      type: 'FeatureCollection' as const,
      features: page.map((row) => this.toFeature(row)),
      pagination: { limit, total, next_cursor: hasMore ? Buffer.from(page.at(-1)!.id).toString('base64url') : null },
    };
  }

  private toFeature(row: FeatureRow) {
    return { type: 'Feature' as const, id: row.id, geometry: row.geom, properties: row.properties };
  }

  private unavailable() {
    return new ServiceUnavailableException({ code: 'DATASET_UNAVAILABLE', message: 'No published map dataset is available.' });
  }

  private rethrow(error: unknown): never {
    if (error instanceof BadRequestException || error instanceof NotFoundException || error instanceof ServiceUnavailableException) throw error;
    const failure = classifyDatabaseFailure(error);
    const code = failure.category === 'authentication' ? 'DATABASE_AUTHENTICATION_FAILED'
      : failure.category === 'network' ? 'DATABASE_NETWORK_UNAVAILABLE'
        : failure.category === 'cold_start' ? 'DATABASE_COLD_START'
          : 'DATA_UNAVAILABLE';
    this.logger.error(JSON.stringify({
      event: 'database_request_failed',
      correlation_id: getCorrelationId(),
      error_code: failure.code,
      error_category: failure.category,
    }));
    throw new ServiceUnavailableException({ code, message: failure.message });
  }
}
