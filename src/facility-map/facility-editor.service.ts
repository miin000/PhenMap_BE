import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { FACILITY_DB } from './database.js';
import type { EditorActor } from './editor-auth.guard.js';

type EntityType = 'building' | 'floor';
type Operation = 'create' | 'update' | 'delete';
export type DraftInput = {
  entity_type: EntityType;
  operation: Operation;
  entity_id?: string;
  payload: Record<string, unknown>;
  confirm_impact?: boolean;
};
type ActiveVersion = { id: string; version: string };

@Injectable()
export class FacilityEditorService {
  constructor(@Inject(FACILITY_DB) private readonly db: Pool) {}

  async listBuildings() {
    const active = await this.activeDataset();
    const result = await this.db.query(`
      SELECT e.id, e.code, e.name, e.anchor_lng, e.anchor_lat, e.rotation_deg, e.status,
        v.is_synthetic, v.quality_flags, ST_AsGeoJSON(v.footprint)::jsonb AS footprint,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', f.id, 'level', f.level, 'name', f.name, 'sort_order', f.sort_order,
            'elevation_m', f.elevation_m, 'status', f.status,
            'is_synthetic', fv.is_synthetic,
            'room_count', (SELECT count(*)::integer FROM facility.room r WHERE r.floor_id=f.id AND r.status<>'archived'),
            'asset_count', (SELECT count(*)::integer FROM facility.asset a JOIN facility.room r ON r.id=a.room_id WHERE r.floor_id=f.id AND r.status<>'archived')
          ) ORDER BY f.sort_order, f.level)
          FROM facility.floor f
          LEFT JOIN facility.floor_version fv ON fv.floor_id=f.id AND fv.dataset_version_id=$1
          WHERE f.building_id=e.id AND f.status='active'
        ), '[]'::jsonb) AS floors
      FROM facility.building e
      JOIN facility.building_version v ON v.building_id=e.id AND v.dataset_version_id=$1
      WHERE e.status='active' AND COALESCE(v.status,'active')<>'archived' AND NOT v.is_footprint_only
      ORDER BY e.code`, [active.id]);
    return { dataset_version: active.id, buildings: result.rows };
  }

  async getImpact(entityType: EntityType, entityId: string) {
    assertUuid(entityId, 'entityId');
    if (entityType === 'building') {
      const building = await this.db.query<{ id: string }>('SELECT id FROM facility.building WHERE id=$1', [entityId]);
      if (!building.rowCount) throw new NotFoundException('Building not found.');
      const floors = await this.db.query<{ id: string }>('SELECT id FROM facility.floor WHERE building_id=$1', [entityId]);
      const floorIds = floors.rows.map((row) => row.id);
      const [rooms, spaces, history] = await Promise.all([
        this.db.query<{ count: number }>('SELECT count(*)::integer count FROM facility.room WHERE building_id=$1', [entityId]),
        floorIds.length
          ? this.db.query<{ count: number }>('SELECT count(*)::integer count FROM facility.space_version WHERE floor_id=ANY($1::uuid[])', [floorIds])
          : Promise.resolve({ rows: [{ count: 0 }] }),
        this.db.query<{ count: number }>('SELECT count(*)::integer count FROM facility.building_version WHERE building_id=$1', [entityId]),
      ]);
      const roomIds = await this.db.query<{ id: string }>('SELECT id FROM facility.room WHERE building_id=$1', [entityId]);
      const assetIds = roomIds.rowCount
        ? await this.db.query<{ id: string }>('SELECT id FROM facility.asset WHERE room_id=ANY($1::uuid[])', [roomIds.rows.map((row) => row.id)])
        : { rows: [] as { id: string }[] };
      const reportRefs = await this.reportReferenceCount(roomIds.rows.map((row) => row.id), assetIds.rows.map((row) => row.id));
      const related = Number(rooms.rows[0]?.count ?? 0) + Number(spaces.rows[0]?.count ?? 0) + reportRefs > 0;
      return {
        entity_type: 'building', entity_id: entityId,
        impact: {
          floors: floorIds.length, rooms: Number(rooms.rows[0]?.count ?? 0),
          mapped_spaces: Number(spaces.rows[0]?.count ?? 0), report_references: reportRefs,
          historical_versions: Number(history.rows[0]?.count ?? 0),
        },
        delete_mode: related || Number(history.rows[0]?.count ?? 0) > 0 ? 'archive' : 'hard_delete',
      };
    }

    const floor = await this.db.query<{ id: string }>('SELECT id FROM facility.floor WHERE id=$1', [entityId]);
    if (!floor.rowCount) throw new NotFoundException('Floor not found.');
    const [rooms, spaces, history] = await Promise.all([
      this.db.query<{ id: string }>('SELECT id FROM facility.room WHERE floor_id=$1', [entityId]),
      this.db.query<{ count: number }>('SELECT count(*)::integer count FROM facility.space_version WHERE floor_id=$1', [entityId]),
      this.db.query<{ count: number }>('SELECT count(*)::integer count FROM facility.floor_version WHERE floor_id=$1', [entityId]),
    ]);
    const roomIds = rooms.rows.map((row) => row.id);
    const assets = roomIds.length
      ? await this.db.query<{ id: string }>('SELECT id FROM facility.asset WHERE room_id=ANY($1::uuid[])', [roomIds])
      : { rows: [] as { id: string }[] };
    const reportRefs = await this.reportReferenceCount(roomIds, assets.rows.map((row) => row.id));
    const related = roomIds.length > 0 || Number(spaces.rows[0]?.count ?? 0) > 0 || reportRefs > 0;
    return {
      entity_type: 'floor', entity_id: entityId,
      impact: {
        rooms: roomIds.length, assets: assets.rows.length,
        mapped_spaces: Number(spaces.rows[0]?.count ?? 0), report_references: reportRefs,
        historical_versions: Number(history.rows[0]?.count ?? 0),
      },
      delete_mode: related || Number(history.rows[0]?.count ?? 0) > 0 ? 'archive' : 'hard_delete',
    };
  }

  async createDraft(input: DraftInput, actor: EditorActor) {
    validateDraft(input);
    const required = input.entity_type === 'building' ? 'geometry.edit' : 'layout.edit';
    if (!actor.permissions.includes(required)) throw new ForbiddenException({ code: 'EDITOR_PERMISSION_REQUIRED', message: `Missing permission: ${required}` });
    let targetId = input.entity_id;
    if (input.entity_type === 'building' && input.operation !== 'create') {
      assertUuid(targetId, 'entity_id');
      const found = await this.db.query('SELECT 1 FROM facility.building WHERE id=$1', [targetId]);
      if (!found.rowCount) throw new NotFoundException('Building not found.');
    }
    if (input.entity_type === 'floor') {
      if (input.operation === 'create') {
        targetId = undefined;
        assertUuid(input.payload.building_id, 'payload.building_id');
        const building = await this.db.query("SELECT 1 FROM facility.building WHERE id=$1 AND status='active'", [input.payload.building_id]);
        if (!building.rowCount) throw new NotFoundException('Active building not found.');
      } else {
        assertUuid(targetId, 'entity_id');
        const found = await this.db.query('SELECT 1 FROM facility.floor WHERE id=$1', [targetId]);
        if (!found.rowCount) throw new NotFoundException('Floor not found.');
      }
    }
    if (input.operation === 'delete' && targetId) {
      const impact = await this.getImpact(input.entity_type, targetId);
      const counts = Object.values(impact.impact).reduce<number>((total, count) => total + Number(count), 0);
      if (counts > 0 && input.confirm_impact !== true) {
        throw new ConflictException({ code: 'DELETE_IMPACT_CONFIRMATION_REQUIRED', message: 'Confirm the displayed deletion impact before continuing.', ...impact });
      }
    }

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const active = await this.activeDataset(client, true);
      const id = randomUUID();
      const payload = { ...input.payload, entity_type: input.entity_type, operation: input.operation, entity_id: targetId ?? null };
      const title = `${input.operation} ${input.entity_type}${targetId ? ` ${targetId}` : ''}`;
      const result = await client.query(`
        INSERT INTO facility.change_set (id,title,status,scope_floor_id,created_by,based_dataset_version_id,draft_payload)
        VALUES ($1,$2,'draft',$3,$4,$5,$6::jsonb)
        RETURNING id,status,created_at,based_dataset_version_id,draft_payload`,
      [id, title, input.entity_type === 'floor' ? targetId ?? null : null, actor.sub, active.id, JSON.stringify(payload)]);
      await this.audit(client, actor.sub, 'draft.create', input.entity_type, targetId ?? id, 'success', {
        change_set_id: id, operation: input.operation,
      });
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDatabaseError(error);
    } finally {
      client.release();
    }
  }

  async publish(changeSetId: string, actor: EditorActor) {
    assertUuid(changeSetId, 'changeSetId');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const active = await this.activeDataset(client, true);
      const draftResult = await client.query<QueryResultRow & {
        id: string; status: string; based_dataset_version_id: string; draft_payload: DraftInput;
      }>(`SELECT id,status,based_dataset_version_id,draft_payload FROM facility.change_set WHERE id=$1 FOR UPDATE`, [changeSetId]);
      const draft = draftResult.rows[0];
      if (!draft) throw new NotFoundException('Change set not found.');
      if (draft.status !== 'draft') throw new ConflictException('Only a draft change set can be published.');
      if (draft.based_dataset_version_id !== active.id) throw new ConflictException({ code: 'DATASET_VERSION_CONFLICT', message: 'The published dataset changed after this draft was created.' });
      const data = draft.draft_payload as unknown as Record<string, unknown>;
      const entityType = data.entity_type as EntityType;
      const operation = data.operation as Operation;
      const requiredPermissions = entityType === 'building' ? ['geometry.edit', 'layout.publish'] : ['layout.edit', 'layout.publish'];
      if (requiredPermissions.some((permission) => !actor.permissions.includes(permission))) {
        throw new ForbiddenException({ code: 'EDITOR_PERMISSION_REQUIRED', message: `Missing permission: ${requiredPermissions.find((permission) => !actor.permissions.includes(permission))}` });
      }
      let targetId = typeof data.entity_id === 'string' ? data.entity_id : undefined;
      if (entityType === 'building' && operation === 'create') targetId = randomUUID();
      const geometry = entityType === 'building' && operation !== 'delete'
        ? await this.effectiveFootprint(client, active.id, targetId, data)
        : undefined;
      if (geometry) await this.validateFootprint(client, active.id, targetId, geometry);

      const newDatasetId = randomUUID();
      const version = `editor-${Date.now().toString(36)}-${newDatasetId.slice(0, 8)}`;
      const timestampResult = await client.query<{ published_at: Date }>('SELECT transaction_timestamp() AS published_at');
      const publishedAt = timestampResult.rows[0]!.published_at;
      await client.query(`
        INSERT INTO facility.dataset_version (id,version,source_name,source_checksum,status,change_set_id)
        VALUES ($1,$2,'webgis-editor',$3,'loading',$4)`,
      [newDatasetId, version, `editor:${changeSetId}`, changeSetId]);

      if (entityType === 'building') await this.applyBuildingDraft(client, active.id, targetId, operation, data, geometry);
      else await this.applyFloorDraft(client, active.id, targetId, operation, data);

      await this.clonePublishedSnapshot(client, active.id, newDatasetId, publishedAt, changeSetId, entityType, targetId, operation, data, geometry);
      await client.query("UPDATE facility.dataset_version SET status='retired' WHERE id=$1", [active.id]);
      await client.query("UPDATE facility.dataset_version SET status='published',published_at=$2 WHERE id=$1", [newDatasetId, publishedAt]);
      await client.query("UPDATE facility.change_set SET status='published',published_at=$2 WHERE id=$1", [changeSetId, publishedAt]);
      await this.audit(client, actor.sub, 'dataset.publish', entityType, targetId ?? changeSetId, 'success', {
        change_set_id: changeSetId, previous_dataset_version: active.id, dataset_version: newDatasetId,
      });
      await client.query('COMMIT');
      return { change_set_id: changeSetId, status: 'published', dataset_version: newDatasetId, version };
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapDatabaseError(error);
    } finally {
      client.release();
    }
  }

  /** Reuse the dataset versioning path for a room-layout publish. */
  async cloneLayoutDatasetSnapshot(client: PoolClient, oldId: string, newId: string, at: Date, changeSetId: string) {
    await this.clonePublishedSnapshot(client, oldId, newId, at, changeSetId, 'floor', undefined, 'update', {});
  }

  private async effectiveFootprint(client: PoolClient, datasetId: string, buildingId: string | undefined, data: Record<string, unknown>) {
    const supplied = data.footprint;
    if (supplied) {
      const geojson = validateGeoJson(supplied);
      const valid = await client.query<{ valid: boolean; polygonal: boolean }>(`
        SELECT ST_IsValid(g.geom) AS valid,
          GeometryType(g.geom) IN ('POLYGON','MULTIPOLYGON') AS polygonal
        FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1),4326) geom) g`, [geojson]);
      if (!valid.rows[0]?.valid || !valid.rows[0]?.polygonal) {
        throw new BadRequestException({ code: 'INVALID_FOOTPRINT', message: 'Footprint must be a valid WGS84 polygon or multipolygon.' });
      }
      return geojson;
    }
    if (!buildingId) throw new BadRequestException('A footprint is required to create a building.');
    const current = await client.query<{ footprint: Record<string, unknown> }>(`
      SELECT ST_AsGeoJSON(footprint)::jsonb footprint FROM facility.building_version
      WHERE building_id=$1 AND dataset_version_id=$2`, [buildingId, datasetId]);
    if (!current.rowCount) throw new NotFoundException('Building is absent from the published dataset.');
    return JSON.stringify(current.rows[0]!.footprint);
  }

  private async validateFootprint(client: PoolClient, datasetId: string, buildingId: string | undefined, footprint: string) {
    const overlap = await client.query<{ code: string }>(`
      SELECT b.code FROM facility.building_version v JOIN facility.building b ON b.id=v.building_id
      WHERE v.dataset_version_id=$1 AND b.status='active' AND COALESCE(v.status,'active')<>'archived'
        AND ($2::uuid IS NULL OR b.id<>$2::uuid)
        AND ST_Intersects(ST_Transform(v.footprint,3857),ST_Transform(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($3),4326)),3857))
        AND ST_Area(ST_Intersection(ST_Transform(v.footprint,3857),ST_Transform(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($3),4326)),3857))) > 0.01
      ORDER BY b.code`, [datasetId, buildingId ?? null, footprint]);
    const outsideFloors = await client.query<{ id: string; level: number }>(`
      SELECT f.id::text id,f.level FROM facility.floor f JOIN facility.floor_version fv ON fv.floor_id=f.id AND fv.dataset_version_id=$1
      WHERE f.status='active' AND ($2::uuid IS NULL OR f.building_id=$2::uuid) AND fv.geom IS NOT NULL
        AND NOT ST_CoveredBy(ST_Transform(fv.geom,3857),ST_Transform(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($3),4326)),3857))
      ORDER BY f.level`, [datasetId, buildingId ?? null, footprint]);
    const outsideRooms = buildingId ? await client.query<{ id: string; code: string; level: number }>(`
      SELECT r.id::text id,r.code,f.level FROM facility.room r
      JOIN facility.floor f ON f.id=r.floor_id
      JOIN facility.room_geometry rg ON rg.room_id=r.id AND rg.valid_to IS NULL
      WHERE r.building_id=$1 AND r.status='active' AND rg.geom_4326 IS NOT NULL
        AND NOT ST_CoveredBy(ST_Transform(rg.geom_4326,3857),ST_Transform(ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($2),4326)),3857))
      ORDER BY f.level,r.code`, [buildingId, footprint]) : { rows: [] as { id: string; code: string; level: number }[] };
    if (overlap.rowCount || outsideFloors.rowCount || outsideRooms.rows.length) {
      throw new ConflictException({
        code: 'FOOTPRINT_PUBLISH_CONFLICT',
        message: 'Footprint publish is blocked because it overlaps another building or no longer contains a floor or room.',
        conflicts: {
          overlapping_buildings: overlap.rows.map((row) => row.code),
          floors_outside: outsideFloors.rows,
          rooms_outside: outsideRooms.rows,
        },
      });
    }
  }

  private async applyBuildingDraft(client: PoolClient, datasetId: string, buildingId: string | undefined, operation: Operation,
    data: Record<string, unknown>, footprint?: string) {
    if (operation === 'delete') {
      await client.query("UPDATE facility.building SET status='archived' WHERE id=$1", [buildingId]);
      return;
    }
    const code = optionalText(data.code, 'code', 32);
    const name = optionalText(data.name, 'name', 160);
    const rotation = data.rotation_deg == null ? (operation === 'create' ? 0 : null) : finiteNumber(data.rotation_deg, 'rotation_deg');
    const anchor = await client.query<{ lng: number; lat: number }>(`
      SELECT ST_X(ST_PointOnSurface(g.geom)) lng, ST_Y(ST_PointOnSurface(g.geom)) lat
      FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON($1),4326) geom) g`, [footprint]);
    if (operation === 'create') {
      const campus = await client.query<{ campus_id: string }>(
        'SELECT campus_id FROM facility.campus_version WHERE dataset_version_id=$1 LIMIT 1', [datasetId]);
      if (!campus.rowCount) throw new ServiceUnavailableException('No campus exists in the published dataset.');
      buildingId ??= randomUUID();
      await client.query(`
        INSERT INTO facility.building (id,campus_id,uid,source_code,source_fid,code,name,anchor_lng,anchor_lat,rotation_deg,status)
        VALUES ($1,$2,$3,'webgis-editor',$4,$5,$6,$7,$8,$9,'active')`,
      [buildingId, campus.rows[0]!.campus_id, `editor:${buildingId}`, buildingId, code, name,
        anchor.rows[0]!.lng, anchor.rows[0]!.lat, rotation]);
    } else {
      await client.query(`
        UPDATE facility.building SET code=COALESCE($2,code),name=COALESCE($3,name),
          anchor_lng=$4,anchor_lat=$5,rotation_deg=COALESCE($6,rotation_deg),status='active'
        WHERE id=$1`, [buildingId, code ?? null, name ?? null, anchor.rows[0]!.lng, anchor.rows[0]!.lat, rotation]);
    }
  }

  private async applyFloorDraft(client: PoolClient, _datasetId: string, floorId: string | undefined, operation: Operation,
    data: Record<string, unknown>) {
    if (operation === 'delete') {
      await client.query("UPDATE facility.floor SET status='archived' WHERE id=$1", [floorId]);
      return;
    }
    const level = positiveInteger(data.level, 'level');
    const name = optionalText(data.name, 'name', 100) ?? `Tầng ${level}`;
    const elevation = data.elevation_m == null ? 0 : finiteNumber(data.elevation_m, 'elevation_m');
    if (elevation < 0) throw new BadRequestException('elevation_m must be zero or greater.');
    if (operation === 'create') {
      await client.query(`
        INSERT INTO facility.floor (building_id,floor_number,level,name,sort_order,elevation_m,status)
        VALUES ($1,$2,$2,$3,$2,$4,'active')`, [data.building_id, level, name, elevation]);
    } else {
      await client.query(`
        UPDATE facility.floor SET floor_number=$2,level=$2,name=$3,sort_order=$2,elevation_m=$4,status='active'
        WHERE id=$1`, [floorId, level, name, elevation]);
    }
  }

  private async clonePublishedSnapshot(client: PoolClient, oldId: string, newId: string, at: Date, changeSetId: string,
    entityType: EntityType, targetId: string | undefined, operation: Operation, data: Record<string, unknown>, footprint?: string) {
    for (const table of ['campus_version','building_version','floor_version','space_version','parking_lot_version','gate_version']) {
      await client.query(`UPDATE facility.${table} SET valid_to=$2 WHERE dataset_version_id=$1 AND valid_to IS NULL`, [oldId, at]);
    }
    await client.query(`
      INSERT INTO facility.campus_version (campus_id,dataset_version_id,name,boundary,change_set_id,source_attributes,is_synthetic,valid_from)
      SELECT campus_id,$2,name,boundary,$3,source_attributes,is_synthetic,$4 FROM facility.campus_version WHERE dataset_version_id=$1`,
    [oldId, newId, changeSetId, at]);

    const buildingId = entityType === 'building' ? targetId : undefined;
    await client.query(`
      INSERT INTO facility.building_version (
        building_id,dataset_version_id,name,code,building_type,status,footprint,num_floors,floor_count,
        floor_height_m,height_m,extrusion_eligible,quality_flags,source_attributes,is_synthetic,change_set_id,
        is_footprint_only,valid_from
      )
      SELECT v.building_id,$2,
        CASE WHEN b.id=$3 THEN COALESCE($4,b.name) ELSE v.name END,
        CASE WHEN b.id=$3 THEN COALESCE($5,b.code) ELSE v.code END,
        v.building_type,
        CASE WHEN b.id=$3 AND $7='delete' THEN 'archived' ELSE COALESCE(v.status,'active') END,
        CASE WHEN b.id=$3 AND $6::text IS NOT NULL THEN ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($6),4326)) ELSE v.footprint END,
        (SELECT count(*)::integer FROM facility.floor f WHERE f.building_id=b.id AND f.status='active'),
        (SELECT count(*)::integer FROM facility.floor f WHERE f.building_id=b.id AND f.status='active'),
        v.floor_height_m,v.height_m,v.extrusion_eligible,v.quality_flags,v.source_attributes,v.is_synthetic,$8,v.is_footprint_only,$9
      FROM facility.building_version v JOIN facility.building b ON b.id=v.building_id
      WHERE v.dataset_version_id=$1 AND ($10::uuid IS NULL OR b.id<>$10::uuid)`,
    [oldId, newId, buildingId ?? null, optionalText(data.name, 'name', 160) ?? null,
      optionalText(data.code, 'code', 32) ?? null, footprint ?? null,
      operation, changeSetId, at, operation === 'create' ? buildingId : null]);

    if (entityType === 'building' && operation === 'create') {
      const newBuilding = await client.query<{ id: string; code: string; name: string; status: string }>(
        'SELECT id,code,name,status FROM facility.building WHERE source_code=$1 AND source_fid=$2', ['webgis-editor', targetId]);
      const row = newBuilding.rows[0];
      if (row) {
        await client.query(`
          INSERT INTO facility.building_version (
            building_id,dataset_version_id,name,code,building_type,status,footprint,num_floors,floor_count,
            floor_height_m,height_m,extrusion_eligible,quality_flags,source_attributes,is_synthetic,change_set_id,
            is_footprint_only,valid_from
          ) VALUES ($1,$2,$3,$4,'academic','active',ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($5),4326)),0,0,3.6,NULL,false,
            ARRAY['synthetic_geometry','height_review_required'],'{}'::jsonb,true,$6,false,$7)`,
        [row.id, newId, row.name, row.code, footprint, changeSetId, at]);
      }
    }

    await client.query(`
      INSERT INTO facility.floor_version (
        floor_id,building_version_id,dataset_version_id,elevation_m,geom,source_attributes,is_synthetic,change_set_id,
        base_height_m,top_height_m,footprint_building_id,valid_from,floor_number,status
      )
      SELECT fv.floor_id,nbv.id,$2,f.elevation_m,fv.geom,fv.source_attributes,fv.is_synthetic,$3,
        fv.base_height_m,fv.top_height_m,fv.footprint_building_id,$4,f.level,f.status
      FROM facility.floor_version fv
      JOIN facility.floor f ON f.id=fv.floor_id
      JOIN facility.building_version nbv ON nbv.building_id=f.building_id AND nbv.dataset_version_id=$2
      WHERE fv.dataset_version_id=$1 AND fv.valid_to=$4 AND f.status='active'`, [oldId, newId, changeSetId, at]);

    if (entityType === 'floor' && operation === 'create') {
      const floor = await client.query<{ id: string; building_id: string; elevation_m: number; level: number }>(`
        SELECT id,building_id,elevation_m,level FROM facility.floor WHERE building_id=$1 AND level=$2 AND status='active'`,
      [data.building_id, data.level]);
      const row = floor.rows[0];
      if (row) {
        const newBuildingVersion = await client.query<{ id: string }>(
          'SELECT id FROM facility.building_version WHERE building_id=$1 AND dataset_version_id=$2', [row.building_id, newId]);
        await client.query(`
          INSERT INTO facility.floor_version (
            floor_id,building_version_id,dataset_version_id,elevation_m,geom,source_attributes,is_synthetic,
            base_height_m,top_height_m,footprint_building_id,valid_from,floor_number,status
          ) SELECT $1,bv.id,$2,$3,bv.footprint,jsonb_build_object('source','editor','is_synthetic',true),true,
            NULL,NULL,bv.building_id,$4,$6,'active' FROM facility.building_version bv WHERE bv.id=$5`,
        [row.id, newId, row.elevation_m, at, newBuildingVersion.rows[0]?.id, row.level]);
        await client.query(`
          INSERT INTO facility.floor_geometry (floor_id,boundary,is_synthetic,valid_from)
          VALUES ($1,ST_GeomFromEWKT('SRID=0;POLYGON((0 0,40 0,40 30,0 30,0 0))'),true,$2)`, [row.id, at]);
      }
    }

    for (const table of ['space_version','parking_lot_version','gate_version']) {
      const columns = table === 'space_version'
        ? 'space_id,floor_id,dataset_version_id,code,name,space_type,geom,capacity,source_attributes,is_synthetic,change_set_id,valid_from'
        : table === 'parking_lot_version'
          ? 'parking_lot_id,dataset_version_id,name,capacity,vehicle_type,geom,source_attributes,is_synthetic,change_set_id,valid_from'
          : 'gate_id,dataset_version_id,name,card_required,geom,source_attributes,is_synthetic,change_set_id,valid_from';
      const select = table === 'space_version'
        ? `space_id,floor_id,$2,code,name,space_type,geom,capacity,source_attributes,is_synthetic,$3,$4`
        : table === 'parking_lot_version'
          ? `parking_lot_id,$2,name,capacity,vehicle_type,geom,source_attributes,is_synthetic,$3,$4`
          : `gate_id,$2,name,card_required,geom,source_attributes,is_synthetic,$3,$4`;
      await client.query(`INSERT INTO facility.${table} (${columns}) SELECT ${select} FROM facility.${table} WHERE dataset_version_id=$1 AND valid_to=$4`,
        [oldId, newId, changeSetId, at]);
    }
    await client.query(`
      INSERT INTO facility.room_geometry_snapshot (
        room_id,dataset_version_id,floor_id,building_id,layout_version_id,room_code,room_name,
        room_type_code,room_type_color,capacity,position_note,room_status,x,y,width_m,depth_m,
        geom_local,geom_4326,is_synthetic
      )
      SELECT room_id,$2,floor_id,building_id,layout_version_id,room_code,room_name,
        room_type_code,room_type_color,capacity,position_note,room_status,x,y,width_m,depth_m,
        geom_local,geom_4326,is_synthetic
      FROM facility.room_geometry_snapshot WHERE dataset_version_id=$1
      ON CONFLICT(room_id,dataset_version_id) DO NOTHING`, [oldId, newId]);
    await client.query(`
      INSERT INTO facility.outbox_event (event_type,occurred_at,correlation_id,aggregate_id,aggregate_version,schema_version,payload)
      VALUES ('facility.dataset.published',$1,$2,$3,1,1,$4::jsonb)`,
    [at, randomUUID(), newId, JSON.stringify({ change_set_id: changeSetId, dataset_version: newId })]);
  }

  private async activeDataset(client: Pool | PoolClient = this.db, lock = false): Promise<ActiveVersion> {
    const result = await client.query<ActiveVersion>(
      `SELECT id,version FROM facility.dataset_version WHERE status='published' LIMIT 1${lock ? ' FOR UPDATE' : ''}`);
    if (!result.rowCount) throw new ServiceUnavailableException({ code: 'DATASET_UNAVAILABLE', message: 'No published map dataset is available.' });
    return result.rows[0]!;
  }

  private async audit(client: PoolClient, actor: string, action: string, targetType: string, targetId: string,
    result: 'success' | 'rejected' | 'failed', details: Record<string, unknown>) {
    await client.query(`
      INSERT INTO facility.audit_log (actor,action,target_type,target_id,correlation_id,result,details)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [actor, action, targetType, targetId, randomUUID(), result, JSON.stringify(details)]);
  }

  private async reportReferenceCount(roomIds: string[], assetIds: string[]) {
    if (!roomIds.length && !assetIds.length) return 0;
    const result = await this.db.query<{ count: number }>(`
      SELECT count(*)::integer count FROM report.room_asset_reference
      WHERE (cardinality($1::uuid[])>0 AND room_id=ANY($1::uuid[]))
        OR (cardinality($2::uuid[])>0 AND asset_id=ANY($2::uuid[]))`, [roomIds, assetIds]);
    return Number(result.rows[0]?.count ?? 0);
  }
}

function validateDraft(input: DraftInput) {
  if (!input || !['building', 'floor'].includes(input.entity_type) || !['create', 'update', 'delete'].includes(input.operation)) {
    throw new BadRequestException('entity_type or operation is invalid.');
  }
  if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
    throw new BadRequestException('payload must be an object.');
  }
  if (input.operation === 'create' && input.entity_id) throw new BadRequestException('A create operation must not include entity_id.');
  if (input.operation !== 'create') assertUuid(input.entity_id, 'entity_id');
  if (input.operation !== 'delete') {
    if (input.entity_type === 'building') {
      if (input.operation === 'create' || input.payload.code != null) requiredText(input.payload.code, 'code', 32);
      if (input.operation === 'create' || input.payload.name != null) requiredText(input.payload.name, 'name', 160);
      if (input.operation === 'create' || input.payload.footprint != null) validateGeoJson(input.payload.footprint);
    } else {
      if (input.operation === 'create') assertUuid(input.payload.building_id, 'payload.building_id');
      if (input.operation === 'create' || input.payload.level != null) positiveInteger(input.payload.level, 'level');
    }
  }
}

function assertUuid(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException(`${name} must be a UUID.`);
  }
}

function requiredText(value: unknown, name: string, maxLength: number): string {
  const text = optionalText(value, name, maxLength);
  if (!text) throw new BadRequestException(`${name} is required.`);
  return text;
}

function optionalText(value: unknown, name: string, maxLength: number): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new BadRequestException(`${name} must be non-empty text up to ${maxLength} characters.`);
  }
  return value.trim();
}

function positiveInteger(value: unknown, name: string): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new BadRequestException(`${name} must be a positive integer.`);
  return number;
}

function finiteNumber(value: unknown, name: string): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) throw new BadRequestException(`${name} must be a finite number.`);
  return number;
}

function validateGeoJson(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('footprint must be GeoJSON.');
  const geometry = value as { type?: unknown; coordinates?: unknown };
  if (!['Polygon', 'MultiPolygon'].includes(String(geometry.type)) || !Array.isArray(geometry.coordinates)) {
    throw new BadRequestException('footprint must be a Polygon or MultiPolygon GeoJSON geometry.');
  }
  let points = 0;
  const inspect = (node: unknown): void => {
    if (!Array.isArray(node)) throw new BadRequestException('footprint coordinates are malformed.');
    if (node.length >= 2 && typeof node[0] === 'number' && typeof node[1] === 'number') {
      if (!Number.isFinite(node[0]) || !Number.isFinite(node[1]) || Math.abs(node[0]) > 180 || Math.abs(node[1]) > 90) {
        throw new BadRequestException('footprint coordinates must be valid WGS84 longitude/latitude.');
      }
      points += 1;
      return;
    }
    for (const item of node) inspect(item);
  };
  inspect(geometry.coordinates);
  if (points < 4) throw new BadRequestException('footprint must have at least four coordinate pairs.');
  return JSON.stringify({ type: geometry.type, coordinates: geometry.coordinates });
}

function mapDatabaseError(error: unknown): never {
  if (error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException || error instanceof ServiceUnavailableException) throw error;
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code === '23P01') throw new ConflictException({ code: 'VALIDITY_OVERLAP', message: 'A version validity interval overlaps an existing version.' });
  if (code === '23505' || code === '23503' || code === '23514') throw new ConflictException({ code: 'EDITOR_CONSTRAINT_VIOLATION', message: 'The change conflicts with a uniqueness or integrity rule.' });
  throw error;
}
