import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  isGridOrEdgeAligned,
  rectWithinPolygon,
  resizeRoomWidth,
  roomOverlaps,
  validateAssetLayout,
  type AssetRulePlacement,
  type AssetRuleRoom,
  type AssetRuleType,
  type CollisionPolicy,
  type Boundary,
  type Point,
  type Rect,
} from '@webgis/layout-rules';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { FACILITY_DB } from './database.js';
import type { EditorActor } from './editor-auth.guard.js';
import { FacilityEditorService } from './facility-editor.service.js';

export type LayoutRoomState = 'placed' | 'unplaced' | 'deleted';
export type LayoutRoomInput = {
  room_id: string;
  code: string;
  room_type: string;
  name: string;
  capacity: number | null;
  position_note: string | null;
  attributes?: Record<string, unknown>;
  state: LayoutRoomState;
  confirm_delete?: boolean;
  snap_disabled?: boolean;
  asset_count?: number;
  report_count?: number;
  is_new?: boolean;
  x?: number | null;
  y?: number | null;
  width_m?: number | null;
  depth_m?: number | null;
};
export type LayoutGroupInput = {
  id: string;
  kind: 'adjacent' | 'connected' | 'other';
  members: string[];
  source_notation?: string | null;
  is_new?: boolean;
  deleted?: boolean;
};
export type LayoutAssetInput = AssetRulePlacement & {
  quantity: number;
  attributes?: Record<string, unknown>;
  z_order: number;
  is_new?: boolean;
};
export type LayoutSnapshot = { rooms: LayoutRoomInput[]; groups?: LayoutGroupInput[]; assets?: LayoutAssetInput[] };
export type FloorLayoutPayload = LayoutSnapshot & { expected_version: number };
export type BuildingLayoutConfigPayload = {
  room_depth_m: number | null;
  move_axis: 'x' | 'y' | 'both';
  grid_m: number;
  snap_threshold_px: number;
  min_room_gap_m: number;
  allow_shared_wall: boolean;
};

type CurrentRoom = LayoutRoomInput & { room_id: string; is_new: false };
type RuleIssue = { rule: string; code: string; message: string; room_id?: string; room_code?: string; asset_id?: string };
type FloorContext = {
  floor_id: string;
  building_id: string;
  building_code: string;
  floor_level: number;
  floor_name: string;
  rotation_deg: number;
  footprint: Record<string, unknown> | null;
  boundary: Boundary | null;
  floor_inside_footprint: boolean;
  room_depth_m: number | null;
  move_axis: 'x' | 'y' | 'both';
  grid_m: number;
  snap_threshold_px: number;
  min_room_gap_m: number;
  allow_shared_wall: boolean;
  room_types: Map<string, RoomTypeRule>;
  rooms: CurrentRoom[];
  layout_version: number;
  dataset_version_id: string;
};
type RoomTypeRule = {
  code: string;
  name: string;
  color: string;
  fixed_depth: boolean;
  width_resizable: boolean;
  min_width_m: number | null;
  max_width_m: number | null;
  has_capacity: boolean;
};

@Injectable()
export class FloorLayoutService {
  constructor(
    @Inject(FACILITY_DB) private readonly db: Pool,
    private readonly facilityEditor: FacilityEditorService,
  ) {}

  async updateBuildingConfig(buildingId: string, body: BuildingLayoutConfigPayload, actor: EditorActor) {
    assertUuid(buildingId, 'buildingId');
    requirePermission(actor, 'config.edit');
    validateBuildingConfig(body);
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const building = await client.query<{ code: string }>("SELECT code FROM facility.building WHERE id=$1 AND status='active' FOR UPDATE", [buildingId]);
      if (!building.rowCount) throw new NotFoundException('Active building not found.');
      await client.query(`INSERT INTO facility.building_layout_config(
        building_id,room_depth_m,move_axis,grid_m,snap_threshold_px,min_room_gap_m,allow_shared_wall,allow_overlap,updated_at
      ) VALUES($1,$2,$3,$4,$5,$6,$7,false,now())
      ON CONFLICT(building_id) DO UPDATE SET room_depth_m=EXCLUDED.room_depth_m,move_axis=EXCLUDED.move_axis,
        grid_m=EXCLUDED.grid_m,snap_threshold_px=EXCLUDED.snap_threshold_px,min_room_gap_m=EXCLUDED.min_room_gap_m,
        allow_shared_wall=EXCLUDED.allow_shared_wall,updated_at=now()`, [
        buildingId, body.room_depth_m, body.move_axis, body.grid_m, body.snap_threshold_px,
        body.min_room_gap_m, body.allow_shared_wall,
      ]);
      await this.audit(client, actor.sub, 'layout.config.update', buildingId, 'success', { building_code: building.rows[0]!.code, ...body });
      await client.query('COMMIT');
      return { building_id: buildingId, ...body };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async getLayout(floorId: string, actor: EditorActor) {
    assertUuid(floorId, 'floorId');
    requirePermission(actor, 'layout.edit');
    const context = await this.loadContext(this.db, floorId);
    const groups = await this.db.query(`
      SELECT g.id,g.kind,g.source_notation,g.source_key,
        COALESCE(jsonb_agg(jsonb_build_object('room_id',m.room_id,'sort_order',m.sort_order)
          ORDER BY m.sort_order) FILTER (WHERE m.room_id IS NOT NULL),'[]'::jsonb) AS members
      FROM facility.room_group g LEFT JOIN facility.room_group_member m ON m.group_id=g.id
      WHERE g.floor_id=$1 GROUP BY g.id ORDER BY g.created_at,g.id`, [floorId]);
    const readVersion = await this.activeDataset();
    return {
      floor: {
        id: context.floor_id, building_id: context.building_id, building_code: context.building_code,
        level: context.floor_level, name: context.floor_name, boundary: context.boundary,
        footprint: context.footprint, floor_inside_footprint: context.floor_inside_footprint,
      },
      config: {
        room_depth_m: context.room_depth_m, move_axis: context.move_axis, grid_m: context.grid_m,
        snap_threshold_px: context.snap_threshold_px, min_room_gap_m: context.min_room_gap_m,
        allow_shared_wall: context.allow_shared_wall,
      },
      layout_version: context.layout_version,
      dataset_version: readVersion.id,
      room_types: [...context.room_types.values()],
      rooms: context.rooms,
      groups: groups.rows,
      asset_types: await this.readAssetTypes(this.db),
      assets: await this.readAssets(this.db, floorId),
      asset_policy: await this.readAssetPolicy(this.db),
    };
  }

  async getDraft(changeSetId: string, actor: EditorActor) {
    assertUuid(changeSetId, 'changeSetId');
    requirePermission(actor, 'layout.edit');
    const result = await this.db.query<QueryResultRow & {
      id: string; status: string; created_by: string; scope_floor_id: string;
      based_layout_version: number; draft_payload: LayoutSnapshot;
    }>(`SELECT id,status,created_by,scope_floor_id,based_layout_version,draft_payload
      FROM facility.change_set WHERE id=$1 AND status='draft'`, [changeSetId]);
    const draft = result.rows[0];
    if (!draft) throw new NotFoundException('Draft change set not found.');
    if (draft.created_by !== actor.sub && actor.role !== 'Admin') throw new ForbiddenException('Only the draft owner or an Admin can read this change set.');
    const current = await this.loadContext(this.db, draft.scope_floor_id);
    return {
      change_set_id: draft.id, status: draft.status, floor_id: draft.scope_floor_id,
      expected_version: draft.based_layout_version, rooms: draft.draft_payload.rooms ?? [],
      groups: draft.draft_payload.groups ?? await this.readGroups(this.db, draft.scope_floor_id),
      assets: draft.draft_payload.assets ?? await this.readAssets(this.db, draft.scope_floor_id),
      layout: await this.getLayout(draft.scope_floor_id, actor),
      version_conflict: current.layout_version !== draft.based_layout_version,
      current_version: current.layout_version,
    };
  }

  async discardDraft(changeSetId: string, actor: EditorActor) {
    assertUuid(changeSetId, 'changeSetId');
    requirePermission(actor, 'layout.edit');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ status: string; created_by: string; scope_floor_id: string }>(
        'SELECT status,created_by,scope_floor_id FROM facility.change_set WHERE id=$1 FOR UPDATE', [changeSetId]);
      const draft = result.rows[0];
      if (!draft) throw new NotFoundException('Change set not found.');
      if (draft.status !== 'draft') throw new ConflictException('Only a draft change set can be discarded.');
      if (draft.created_by !== actor.sub && actor.role !== 'Admin') throw new ForbiddenException('Only the draft owner or an Admin can discard this change set.');
      await client.query("UPDATE facility.change_set SET status='discarded' WHERE id=$1", [changeSetId]);
      await this.audit(client, actor.sub, 'layout.draft.discard', draft.scope_floor_id, 'success', { change_set_id: changeSetId });
      await client.query('COMMIT');
      return { change_set_id: changeSetId, status: 'discarded' };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async createDraft(floorId: string, body: FloorLayoutPayload, actor: EditorActor) {
    assertUuid(floorId, 'floorId');
    requirePermission(actor, 'layout.edit');
    validatePayload(body);
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const dataset = await this.activeDataset(client, true);
      const floorLock = await client.query('SELECT id FROM facility.floor WHERE id=$1 AND status=\'active\' FOR UPDATE', [floorId]);
      if (!floorLock.rowCount) throw new NotFoundException('Active floor not found.');
      const context = await this.loadContext(client, floorId);
      assertExpectedVersion(body.expected_version, context.layout_version);
      const id = randomUUID();
      const groups = body.groups ?? await this.readGroups(client, floorId);
      const assets = body.assets ?? await this.readAssets(client, floorId);
      const result = await client.query(`
        INSERT INTO facility.change_set (
          id,title,status,scope_floor_id,created_by,based_dataset_version_id,based_layout_version,draft_payload
        ) VALUES ($1,$2,'draft',$3,$4,$5,$6,$7::jsonb)
        RETURNING id,status,created_at,based_dataset_version_id,based_layout_version,draft_payload`, [
        id, `Edit ${context.building_code} floor ${context.floor_level}`, floorId, actor.sub,
        dataset.id, context.layout_version, JSON.stringify({ rooms: body.rooms, groups, assets }),
      ]);
      const validation = await this.validateSnapshot(client, floorId, body.rooms, context);
      validation.push(...await this.validateGroups(client, floorId, groups, body.rooms));
      validation.push(...await this.validateAssetSnapshot(client, floorId, assets, body.rooms, context));
      await this.audit(client, actor.sub, 'layout.draft.create', floorId, 'success', {
        change_set_id: id, expected_version: body.expected_version,
      });
      await client.query('COMMIT');
      return { ...result.rows[0], validation };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async saveDraft(changeSetId: string, body: FloorLayoutPayload, actor: EditorActor) {
    assertUuid(changeSetId, 'changeSetId');
    requirePermission(actor, 'layout.edit');
    validatePayload(body);
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const dataset = await this.activeDataset(client, true);
      const draftResult = await client.query<QueryResultRow & {
        id: string; status: string; created_by: string; scope_floor_id: string;
        based_dataset_version_id: string; based_layout_version: number;
      }>(`SELECT id,status,created_by,scope_floor_id,based_dataset_version_id,based_layout_version
        FROM facility.change_set WHERE id=$1 FOR UPDATE`, [changeSetId]);
      const draft = draftResult.rows[0];
      if (!draft) throw new NotFoundException('Change set not found.');
      if (draft.status !== 'draft') throw new ConflictException('Only a draft change set can be edited.');
      if (draft.created_by !== actor.sub && actor.role !== 'Admin') throw new ForbiddenException('Only the draft owner or an Admin can edit this change set.');
      if (draft.based_dataset_version_id !== dataset.id) {
        throw new ConflictException({ code: 'DATASET_VERSION_CONFLICT', message: 'The published map dataset changed after this draft was created.' });
      }
      const floorLock = await client.query('SELECT id FROM facility.floor WHERE id=$1 AND status=\'active\' FOR UPDATE', [draft.scope_floor_id]);
      if (!floorLock.rowCount) throw new NotFoundException('Active floor not found.');
      const context = await this.loadContext(client, draft.scope_floor_id);
      assertExpectedVersion(body.expected_version, context.layout_version);
      if (body.expected_version !== draft.based_layout_version) {
        throw new ConflictException({ code: 'LAYOUT_VERSION_CONFLICT', expected_version: draft.based_layout_version, current_version: context.layout_version });
      }
      const groups = body.groups ?? await this.readGroups(client, draft.scope_floor_id);
      const assets = body.assets ?? await this.readAssets(client, draft.scope_floor_id);
      await client.query('UPDATE facility.change_set SET draft_payload=$2::jsonb WHERE id=$1', [
        changeSetId, JSON.stringify({ rooms: body.rooms, groups, assets }),
      ]);
      const validation = await this.validateSnapshot(client, draft.scope_floor_id, body.rooms, context);
      validation.push(...await this.validateGroups(client, draft.scope_floor_id, groups, body.rooms));
      validation.push(...await this.validateAssetSnapshot(client, draft.scope_floor_id, assets, body.rooms, context));
      await this.audit(client, actor.sub, 'layout.draft.save', draft.scope_floor_id, 'success', {
        change_set_id: changeSetId, expected_version: body.expected_version,
      });
      await client.query('COMMIT');
      return { change_set_id: changeSetId, status: 'draft', based_layout_version: body.expected_version, validation };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async validateDraft(changeSetId: string, actor: EditorActor) {
    assertUuid(changeSetId, 'changeSetId');
    requirePermission(actor, 'layout.edit');
    const result = await this.db.query<QueryResultRow & {
      created_by: string; scope_floor_id: string; based_layout_version: number; draft_payload: LayoutSnapshot;
    }>(`SELECT created_by,scope_floor_id,based_layout_version,draft_payload
      FROM facility.change_set WHERE id=$1 AND status='draft'`, [changeSetId]);
    const draft = result.rows[0];
    if (!draft) throw new NotFoundException('Draft change set not found.');
    if (draft.created_by !== actor.sub && actor.role !== 'Admin') throw new ForbiddenException('Only the draft owner or an Admin can validate this change set.');
    const context = await this.loadContext(this.db, draft.scope_floor_id);
    const versionConflict = draft.based_layout_version !== context.layout_version;
    const rooms = draft.draft_payload.rooms ?? [];
    const assets = draft.draft_payload.assets ?? await this.readAssets(this.db, draft.scope_floor_id);
    const issues = await this.validateSnapshot(this.db, draft.scope_floor_id, rooms, context);
    issues.push(...await this.validateGroups(this.db, draft.scope_floor_id,
      draft.draft_payload.groups ?? await this.readGroups(this.db, draft.scope_floor_id), rooms));
    issues.push(...await this.validateAssetSnapshot(this.db, draft.scope_floor_id, assets, rooms, context));
    if (versionConflict) issues.unshift({
      rule: 'VERSION', code: 'LAYOUT_VERSION_CONFLICT',
      message: `Draft is based on layout ${draft.based_layout_version}; current layout is ${context.layout_version}.`,
    });
    return { change_set_id: changeSetId, expected_version: draft.based_layout_version, current_version: context.layout_version, valid: issues.length === 0, issues };
  }

  async publishDraft(changeSetId: string, actor: EditorActor) {
    assertUuid(changeSetId, 'changeSetId');
    requirePermission(actor, 'layout.edit');
    requirePermission(actor, 'layout.publish');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const activeDataset = await this.activeDataset(client, true);
      const draftResult = await client.query<QueryResultRow & {
        id: string; status: string; created_by: string; scope_floor_id: string;
        based_dataset_version_id: string; based_layout_version: number; draft_payload: LayoutSnapshot;
      }>(`SELECT id,status,created_by,scope_floor_id,based_dataset_version_id,based_layout_version,draft_payload
        FROM facility.change_set WHERE id=$1 FOR UPDATE`, [changeSetId]);
      const draft = draftResult.rows[0];
      if (!draft) throw new NotFoundException('Change set not found.');
      if (draft.status !== 'draft') throw new ConflictException('Only a draft change set can be published.');
      if (draft.created_by !== actor.sub && actor.role !== 'Admin') throw new ForbiddenException('Only the draft owner or an Admin can publish this change set.');
      if (draft.based_dataset_version_id !== activeDataset.id) {
        throw new ConflictException({ code: 'DATASET_VERSION_CONFLICT', message: 'The published map dataset changed after this draft was created.' });
      }
      await client.query('SELECT id FROM facility.floor WHERE id=$1 AND status=\'active\' FOR UPDATE', [draft.scope_floor_id]);
      const context = await this.loadContext(client, draft.scope_floor_id);
      if (draft.based_layout_version !== context.layout_version) {
        throw new ConflictException({ code: 'LAYOUT_VERSION_CONFLICT', expected_version: draft.based_layout_version, current_version: context.layout_version });
      }
      const rooms = draft.draft_payload.rooms ?? [];
      const groups = draft.draft_payload.groups ?? await this.readGroups(client, draft.scope_floor_id);
      const assets = draft.draft_payload.assets ?? await this.readAssets(client, draft.scope_floor_id);
      const issues = await this.validateSnapshot(client, draft.scope_floor_id, rooms, context);
      issues.push(...await this.validateGroups(client, draft.scope_floor_id, groups, rooms));
      issues.push(...await this.validateAssetSnapshot(client, draft.scope_floor_id, assets, rooms, context));
      if (issues.length) {
        throw new ConflictException({ code: 'LAYOUT_VALIDATION_FAILED', message: 'Resolve every server validation issue before publishing.', issues });
      }
      const timestamp = await client.query<{ published_at: Date }>('SELECT transaction_timestamp() AS published_at');
      const publishedAt = timestamp.rows[0]!.published_at;
      const nextDatasetId = randomUUID();
      const datasetVersion = `layout-${Date.now().toString(36)}-${nextDatasetId.slice(0, 8)}`;
      await client.query(`INSERT INTO facility.dataset_version (id,version,source_name,source_checksum,status,change_set_id)
        VALUES($1,$2,'floor-editor',$3,'loading',$4)`, [nextDatasetId, datasetVersion, `layout:${changeSetId}`, changeSetId]);
      const nextLayoutVersion = context.layout_version + 1;
      const layoutVersionId = randomUUID();
      await client.query(`INSERT INTO facility.layout_version(id,floor_id,version,change_set_id,created_by,reason,created_at)
        VALUES($1,$2,$3,$4,$5,'Floor Editor publish',$6)`, [
        layoutVersionId, draft.scope_floor_id, nextLayoutVersion, changeSetId, actor.sub, publishedAt,
      ]);
      await this.applyRoomLayout(client, draft.scope_floor_id, context, rooms, layoutVersionId, publishedAt);
      await this.applyAssetLayout(client, draft.scope_floor_id, assets, layoutVersionId);
      await this.applyRoomGroups(client, draft.scope_floor_id, groups, rooms);
      await this.facilityEditor.cloneLayoutDatasetSnapshot(
        client, activeDataset.id, nextDatasetId, publishedAt, changeSetId,
      );
      await this.snapshotRoomTiles(client, nextDatasetId, draft.scope_floor_id);
      await client.query("UPDATE facility.dataset_version SET status='retired' WHERE id=$1", [activeDataset.id]);
      await client.query("UPDATE facility.dataset_version SET status='published',published_at=$2 WHERE id=$1", [nextDatasetId, publishedAt]);
      await client.query("UPDATE facility.change_set SET status='published',published_at=$2 WHERE id=$1", [changeSetId, publishedAt]);
      await client.query(`INSERT INTO facility.outbox_event(event_type,occurred_at,correlation_id,aggregate_id,aggregate_version,schema_version,payload)
        VALUES('facility.geometry_updated',$1,$2,$3,$4,1,$5::jsonb)`, [
        publishedAt, randomUUID(), draft.scope_floor_id, nextLayoutVersion,
        JSON.stringify({ floor_id: draft.scope_floor_id, change_set_id: changeSetId, dataset_version: nextDatasetId, layout_version: nextLayoutVersion }),
      ]);
      await this.audit(client, actor.sub, 'layout.publish', draft.scope_floor_id, 'success', {
        change_set_id: changeSetId, dataset_version: nextDatasetId, layout_version: nextLayoutVersion,
      });
      await client.query('COMMIT');
      return { change_set_id: changeSetId, layout_version: nextLayoutVersion, dataset_version: nextDatasetId, published_at: publishedAt };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  private async loadContext(client: Pool | PoolClient, floorId: string): Promise<FloorContext> {
    const active = await this.activeDataset(client);
    const floorResult = await client.query<QueryResultRow & {
      floor_id: string; building_id: string; building_code: string; floor_level: number; floor_name: string;
      rotation_deg: number; footprint: Record<string, unknown> | null; boundary: Record<string, unknown> | null;
      floor_inside_footprint: boolean; room_depth_m: number | null; move_axis: 'x' | 'y' | 'both';
      grid_m: number; snap_threshold_px: number; min_room_gap_m: number; allow_shared_wall: boolean;
    }>(`
      SELECT f.id AS floor_id,f.building_id,b.code AS building_code,f.level AS floor_level,f.name AS floor_name,
        b.rotation_deg,ST_AsGeoJSON(bv.footprint)::jsonb AS footprint,
        ST_AsGeoJSON(fg.boundary)::jsonb AS boundary,
        CASE WHEN fg.boundary IS NULL THEN false ELSE ST_Covers(
          ST_Buffer(ST_Transform(bv.footprint,32648),0.01),
          ST_SetSRID(ST_Translate(ST_Rotate(ST_SetSRID(fg.boundary,32648),radians(b.rotation_deg)),
            ST_XMin(ST_Envelope(ST_Transform(bv.footprint,32648))),
            ST_YMin(ST_Envelope(ST_Transform(bv.footprint,32648)))),32648)
        ) END AS floor_inside_footprint,
        COALESCE(fo.room_depth_m,bc.room_depth_m) AS room_depth_m,
        COALESCE(fo.move_axis,bc.move_axis,'both') AS move_axis,
        COALESCE(fo.grid_m,bc.grid_m,0.5) AS grid_m,
        COALESCE(fo.snap_threshold_px,bc.snap_threshold_px,8) AS snap_threshold_px,
        COALESCE(fo.min_room_gap_m,bc.min_room_gap_m,0) AS min_room_gap_m,
        COALESCE(fo.allow_shared_wall,bc.allow_shared_wall,true) AS allow_shared_wall
      FROM facility.floor f
      JOIN facility.building b ON b.id=f.building_id
      JOIN facility.building_version bv ON bv.building_id=b.id AND bv.dataset_version_id=$2
      LEFT JOIN facility.floor_geometry fg ON fg.floor_id=f.id AND fg.valid_to IS NULL
      LEFT JOIN facility.building_layout_config bc ON bc.building_id=b.id
      LEFT JOIN facility.floor_layout_override fo ON fo.floor_id=f.id
      WHERE f.id=$1 AND f.status='active'`, [floorId, active.id]);
    const floor = floorResult.rows[0];
    if (!floor) throw new NotFoundException('Active floor or its published building footprint was not found.');
    const types = await client.query<QueryResultRow & RoomTypeRule & { id: string }>(`
      SELECT id,code,name,color,fixed_depth,width_resizable,min_width_m,max_width_m,has_capacity
      FROM facility.room_type ORDER BY sort_order,code`);
    const roomTypes = new Map(types.rows.map((item) => [item.code, {
      code: item.code, name: item.name, color: item.color,
      fixed_depth: item.fixed_depth, width_resizable: item.width_resizable,
      min_width_m: nullableNumber(item.min_width_m), max_width_m: nullableNumber(item.max_width_m),
      has_capacity: item.has_capacity,
    }]));
    const roomRows = await client.query<QueryResultRow & {
      id: string; code: string; room_type: string; name: string; capacity: number | null; attributes: Record<string, unknown>;
      position_note: string | null; status: string; x: number | null; y: number | null;
      width_m: number | null; depth_m: number | null;
      asset_count: number; report_count: number;
    }>(`
      SELECT r.id,r.code,rt.code AS room_type,r.name,r.capacity,r.position_note,r.attributes,r.status,
        g.x,g.y,g.width_m,g.depth_m,
        (SELECT count(*)::integer FROM facility.asset a WHERE a.room_id=r.id AND a.status<>'archived') AS asset_count,
        (SELECT count(*)::integer FROM report.room_asset_reference rr WHERE rr.room_id=r.id) AS report_count
      FROM facility.room r JOIN facility.room_type rt ON rt.id=r.room_type_id
      LEFT JOIN facility.room_geometry g ON g.room_id=r.id AND g.valid_to IS NULL
      WHERE r.floor_id=$1 AND r.status<>'archived'
      ORDER BY r.code`, [floorId]);
    const version = await client.query<{ version: number }>(
      'SELECT COALESCE(max(version),0)::integer AS version FROM facility.layout_version WHERE floor_id=$1', [floorId]);
    return {
      floor_id: floor.floor_id, building_id: floor.building_id, building_code: floor.building_code,
      floor_level: Number(floor.floor_level), floor_name: floor.floor_name, rotation_deg: Number(floor.rotation_deg),
      footprint: floor.footprint, boundary: polygonBoundary(floor.boundary),
      floor_inside_footprint: floor.floor_inside_footprint === true,
      room_depth_m: nullableNumber(floor.room_depth_m), move_axis: floor.move_axis,
      grid_m: Number(floor.grid_m), snap_threshold_px: Number(floor.snap_threshold_px),
      min_room_gap_m: Number(floor.min_room_gap_m), allow_shared_wall: floor.allow_shared_wall,
      room_types: roomTypes,
      rooms: roomRows.rows.map((room) => ({
        room_id: room.id, code: room.code, room_type: room.room_type, name: room.name,
        capacity: room.capacity == null ? null : Number(room.capacity), position_note: room.position_note,
        attributes: room.attributes ?? {},
        asset_count: Number(room.asset_count ?? 0), report_count: Number(room.report_count ?? 0),
        state: room.x == null || room.y == null || room.width_m == null || room.depth_m == null ? 'unplaced' : 'placed',
        is_new: false,
        x: nullableNumber(room.x), y: nullableNumber(room.y),
        width_m: nullableNumber(room.width_m), depth_m: nullableNumber(room.depth_m),
      })),
      layout_version: Number(version.rows[0]?.version ?? 0), dataset_version_id: active.id,
    };
  }

  private async validateSnapshot(
    client: Pool | PoolClient,
    floorId: string,
    rooms: LayoutRoomInput[],
    context?: FloorContext,
  ): Promise<RuleIssue[]> {
    const floor = context ?? await this.loadContext(client, floorId);
    const issues: RuleIssue[] = [];
    if (!floor.boundary) issues.push({ rule: 'R1', code: 'FLOOR_BOUNDARY_MISSING', message: 'This floor has no local-metre boundary.' });
    if (!floor.floor_inside_footprint) issues.push({ rule: 'R11', code: 'FLOOR_OUTSIDE_BUILDING', message: 'The floor boundary is outside the published building footprint.' });

    const activeRooms = rooms.filter((room) => room.state !== 'deleted');
    const seenIds = new Set<string>();
    const seenCodes = new Set<string>();
    for (const room of activeRooms) {
      if (seenIds.has(room.room_id)) issues.push(issue('R13', 'DUPLICATE_ROOM_ID', 'A room appears more than once in this draft.', room));
      seenIds.add(room.room_id);
      const codeKey = room.code.trim().toLocaleUpperCase('en');
      if (seenCodes.has(codeKey)) issues.push(issue('R13', 'DUPLICATE_ROOM_CODE', `Room code ${room.code} appears more than once on this floor.`, room));
      seenCodes.add(codeKey);
    }
    const suppliedIds = new Set(rooms.map((room) => room.room_id));
    for (const current of floor.rooms) {
      if (!suppliedIds.has(current.room_id)) {
        issues.push({ rule: 'R14', code: 'ROOM_MISSING_FROM_SNAPSHOT', message: `Room ${current.code} must remain in the full layout snapshot or be explicitly archived.`, room_id: current.room_id, room_code: current.code });
      }
    }
    const ids = activeRooms.filter((room) => !room.is_new).map((room) => room.room_id);
    const codes = [...seenCodes];
    if (codes.length) {
      const conflicts = await client.query<{ id: string; code: string }>(`
        SELECT id,code FROM facility.room WHERE building_id=$1 AND status<>'archived'
          AND upper(code)=ANY($2::text[]) AND NOT (id=ANY($3::uuid[]))`, [
        floor.building_id, codes, ids,
      ]);
      for (const duplicate of conflicts.rows) {
        issues.push({ rule: 'R13', code: 'ROOM_CODE_EXISTS_IN_BUILDING', message: `Room code ${duplicate.code} is already used in ${floor.building_code}.` });
      }
    }

    const placed = activeRooms.filter((room) => room.state === 'placed');
    const boundary = floor.boundary ?? [];
    for (const room of placed) {
      const type = floor.room_types.get(room.room_type);
      if (!type) {
        issues.push(issue('ROOM_TYPE', 'ROOM_TYPE_NOT_FOUND', `Room type ${room.room_type} does not exist.`, room));
        continue;
      }
      if (!type.has_capacity && room.capacity != null) {
        issues.push(issue('ROOM_TYPE', 'ROOM_CAPACITY_NOT_SUPPORTED', `Room type ${room.room_type} does not support capacity.`, room));
      }
      const rect = roomRect(room);
      if (!rect) {
        issues.push(issue('R1', 'ROOM_GEOMETRY_INVALID', 'A placed room needs finite x, y, width and depth values greater than zero.', room));
        continue;
      }
      if (floor.boundary && !rectWithinPolygon(rect, floor.boundary, 0.01)) {
        issues.push(issue('R1', 'ROOM_OUTSIDE_FLOOR', 'The room polygon must remain inside the floor boundary within 1 cm.', room));
      }
      if (type.fixed_depth) {
        if (floor.room_depth_m == null) {
          issues.push(issue('R2', 'ROOM_DEPTH_NOT_CONFIGURED', 'Set a measured room_depth_m before placing this fixed-depth room type.', room));
        } else if (Math.abs(rect.height - floor.room_depth_m) > 0.001) {
          issues.push(issue('R2', 'ROOM_DEPTH_FIXED', `Depth must equal the configured ${floor.room_depth_m} m.`, room));
        }
      }

      const previous = floor.rooms.find((item) => item.room_id === room.room_id && item.state === 'placed');
      if (previous && previous.x != null && previous.y != null) {
        const dx = Math.abs(rect.x - previous.x);
        const dy = Math.abs(rect.y - previous.y);
        if ((floor.move_axis === 'x' && dy > 0.001) || (floor.move_axis === 'y' && dx > 0.001)) {
          issues.push(issue('R3', 'ROOM_MOVE_AXIS', `Movement is restricted to the ${floor.move_axis} axis.`, room));
        }
        if (previous.width_m != null && Math.abs(rect.width - previous.width_m) > 0.001) {
          if (!type.width_resizable) {
            issues.push(issue('R4', 'ROOM_WIDTH_LOCKED', 'This room type does not allow width changes.', room));
          } else if (type.min_width_m == null || type.max_width_m == null) {
            issues.push(issue('R4', 'ROOM_WIDTH_LIMITS_MISSING', 'Set min_width_m and max_width_m before resizing this room type.', room));
          } else {
            try {
              const adjusted = resizeRoomWidth(rect.width, previous.width_m, type.min_width_m, type.max_width_m, floor.grid_m, true);
              if (Math.abs(adjusted.value - rect.width) > 0.001) {
                issues.push(issue('R4', 'ROOM_WIDTH_RANGE', `Width must be between ${type.min_width_m} m and ${type.max_width_m} m on the ${floor.grid_m} m grid.`, room));
              }
            } catch {
              issues.push(issue('R4', 'ROOM_WIDTH_RANGE', 'No permitted grid-aligned width fits the configured limits.', room));
            }
          }
        }
      } else if (type.width_resizable && type.min_width_m != null && type.max_width_m != null) {
        try {
          const adjusted = resizeRoomWidth(rect.width, rect.width, type.min_width_m, type.max_width_m, floor.grid_m, true);
          if (Math.abs(adjusted.value - rect.width) > 0.001) {
            issues.push(issue('R4', 'ROOM_WIDTH_RANGE', `Width must be between ${type.min_width_m} m and ${type.max_width_m} m on the ${floor.grid_m} m grid.`, room));
          }
        } catch {
          issues.push(issue('R4', 'ROOM_WIDTH_RANGE', 'No permitted grid-aligned width fits the configured limits.', room));
        }
      }
    }

    for (const room of placed) {
      const candidate = roomRect(room);
      if (!candidate) continue;
      const others = placed.filter((other) => other.room_id !== room.room_id).map(roomRect).filter((value): value is Rect => value !== null);
      if (roomOverlaps(candidate, others, floor.allow_shared_wall).length
        || (floor.min_room_gap_m > 0 && others.some((other) => rectGap(candidate, other) + 0.0001 < floor.min_room_gap_m))) {
        issues.push(issue('R5', 'ROOMS_OVERLAP', 'This room overlaps another room on the same floor.', room));
      }
      const edgesX = [...boundary.map((point) => point.x), ...placed.filter((other) => other.room_id !== room.room_id)
        .flatMap((other) => { const rect = roomRect(other); return rect ? [rect.x, rect.x + rect.width] : []; })];
      const edgesY = [...boundary.map((point) => point.y), ...placed.filter((other) => other.room_id !== room.room_id)
        .flatMap((other) => { const rect = roomRect(other); return rect ? [rect.y, rect.y + rect.height] : []; })];
      if (!room.snap_disabled && (!isGridOrEdgeAligned(candidate.x, floor.grid_m, edgesX)
        || !isGridOrEdgeAligned(candidate.y, floor.grid_m, edgesY)
        || !isGridOrEdgeAligned(candidate.x + candidate.width, floor.grid_m, edgesX)
        || !isGridOrEdgeAligned(candidate.y + candidate.height, floor.grid_m, edgesY))) {
        issues.push(issue('R6', 'ROOM_SNAP_ALIGNMENT', `Room edges must snap to the ${floor.grid_m} m grid or a nearby room/floor edge.`, room));
      }
    }
    const deletedRooms = rooms.filter((room) => room.state === 'deleted' && !room.confirm_delete);
    for (const room of deletedRooms) {
      const related = await client.query<{ asset_count: number; report_count: number }>(`
        SELECT (SELECT count(*)::integer FROM facility.asset WHERE room_id=$1 AND status<>'archived') AS asset_count,
          (SELECT count(*)::integer FROM report.room_asset_reference WHERE room_id=$1) AS report_count`, [room.room_id]);
      const row = related.rows[0];
      if (Number(row?.asset_count ?? 0) || Number(row?.report_count ?? 0)) {
        issues.push({ rule: 'R14', code: 'ROOM_DELETE_CONFIRMATION_REQUIRED', message: `Archiving ${room.code} affects ${Number(row?.asset_count ?? 0)} assets and ${Number(row?.report_count ?? 0)} report references. Confirm the listed impact.`, room_id: room.room_id, room_code: room.code });
      }
    }
    return deduplicateIssues(issues);
  }

  private async applyRoomLayout(
    client: PoolClient,
    floorId: string,
    context: FloorContext,
    rooms: LayoutRoomInput[],
    layoutVersionId: string,
    at: Date,
  ) {
    await client.query(`UPDATE facility.room_geometry SET valid_to=$2
      WHERE room_id IN (SELECT id FROM facility.room WHERE floor_id=$1) AND valid_to IS NULL`, [floorId, at]);
    for (const room of rooms) {
      if (!isUuid(room.room_id)) throw new BadRequestException('Every room_id must be a UUID.');
      if (room.state === 'deleted') {
        if (room.confirm_delete) {
          await client.query("UPDATE facility.asset SET status='archived' WHERE room_id=$1 AND status<>'archived'", [room.room_id]);
        }
        await client.query("UPDATE facility.room SET status='archived' WHERE id=$1 AND floor_id=$2", [room.room_id, floorId]);
        continue;
      }
      const type = context.room_types.get(room.room_type);
      if (!type) throw new BadRequestException(`Unknown room type '${room.room_type}'.`);
      const roomType = await client.query<{ id: string }>('SELECT id FROM facility.room_type WHERE code=$1', [room.room_type]);
      if (!roomType.rowCount) throw new BadRequestException(`Unknown room type '${room.room_type}'.`);
      const status = room.state === 'placed' ? 'active' : 'unplaced';
      if (room.is_new) {
        await client.query(`INSERT INTO facility.room(id,building_id,floor_id,code,room_type_id,name,capacity,position_note,attributes,status,source_ref)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,'floor-editor')`, [
          room.room_id, context.building_id, floorId, room.code.trim(), roomType.rows[0]!.id,
          room.name.trim(), room.capacity, room.position_note, JSON.stringify(room.attributes ?? {}), status,
        ]);
      } else {
        const updated = await client.query(`UPDATE facility.room SET code=$3,room_type_id=$4,name=$5,
          capacity=$6,position_note=$7,attributes=$8::jsonb,status=$9 WHERE id=$1 AND floor_id=$2 RETURNING id`, [
          room.room_id, floorId, room.code.trim(), roomType.rows[0]!.id,
          room.name.trim(), room.capacity, room.position_note, JSON.stringify(room.attributes ?? {}), status,
        ]);
        if (!updated.rowCount) throw new ConflictException({ code: 'ROOM_SCOPE_CHANGED', room_id: room.room_id, message: 'A room in this draft no longer belongs to this floor.' });
      }
      if (room.state !== 'placed') continue;
      const rect = roomRect(room);
      if (!rect) throw new BadRequestException('Placed rooms require a valid local rectangle.');
      await client.query(`
        INSERT INTO facility.room_geometry(
          room_id,geom_local,geom_4326,x,y,width_m,depth_m,layout_version_id,valid_from,is_synthetic
        )
        SELECT $1,local.geom,world.geom_4326,$2,$3,$4,$5,$6,$7,fg.is_synthetic
        FROM facility.building_version bv
        JOIN facility.building b ON b.id=bv.building_id
        JOIN facility.floor_geometry fg ON fg.floor_id=$8 AND fg.valid_to IS NULL
        CROSS JOIN LATERAL (SELECT ST_MakeEnvelope(
          $2::double precision,$3::double precision,
          $2::double precision+$4::double precision,$3::double precision+$5::double precision,0
        ) AS geom) local
        CROSS JOIN LATERAL (SELECT ST_Transform(ST_SetSRID(ST_Translate(
          ST_Rotate(local.geom,radians(b.rotation_deg)),
          ST_XMin(ST_Envelope(ST_Transform(bv.footprint,32648))),
          ST_YMin(ST_Envelope(ST_Transform(bv.footprint,32648)))),32648),4326) AS geom_4326) world
        WHERE bv.building_id=$9 AND bv.dataset_version_id=$10`, [
        room.room_id, rect.x, rect.y, rect.width, rect.height, layoutVersionId, at,
        floorId, context.building_id, context.dataset_version_id,
      ]);
    }
  }

  private async readGroups(client: Pool | PoolClient, floorId: string): Promise<LayoutGroupInput[]> {
    const result = await client.query<QueryResultRow & {
      id: string; kind: LayoutGroupInput['kind']; source_notation: string | null; members: string[];
    }>(`
      SELECT g.id,g.kind,g.source_notation,
        COALESCE(array_agg(m.room_id::text ORDER BY m.sort_order) FILTER (WHERE m.room_id IS NOT NULL),'{}') AS members
      FROM facility.room_group g LEFT JOIN facility.room_group_member m ON m.group_id=g.id
      WHERE g.floor_id=$1 GROUP BY g.id ORDER BY g.created_at,g.id`, [floorId]);
    return result.rows.map((row) => ({ ...row, members: row.members ?? [] }));
  }

  private async validateGroups(
    client: Pool | PoolClient, floorId: string, groups: LayoutGroupInput[], rooms: LayoutRoomInput[],
  ): Promise<RuleIssue[]> {
    const issues: RuleIssue[] = [];
    const existing = await client.query<{ id: string }>('SELECT id FROM facility.room_group WHERE floor_id=$1', [floorId]);
    const existingIds = new Set(existing.rows.map((row) => row.id));
    const seen = new Set<string>();
    const roomIds = new Set(rooms.filter((room) => room.state !== 'deleted').map((room) => room.room_id));
    for (const group of groups) {
      if (seen.has(group.id)) issues.push({ rule: 'GROUP', code: 'DUPLICATE_GROUP_ID', message: `Group ${group.id} appears more than once.` });
      seen.add(group.id);
      if (group.is_new ? existingIds.has(group.id) : !existingIds.has(group.id)) {
        issues.push({ rule: 'GROUP', code: group.is_new ? 'GROUP_ID_ALREADY_EXISTS' : 'GROUP_NOT_FOUND', message: `Group ${group.id} does not match this floor.` });
      }
      if (group.deleted) {
        if (group.is_new) issues.push({ rule: 'GROUP', code: 'NEW_GROUP_DELETED', message: 'A new group cannot also be deleted.' });
        continue;
      }
      if (!['adjacent', 'connected', 'other'].includes(group.kind)) {
        issues.push({ rule: 'GROUP', code: 'GROUP_KIND_INVALID', message: `Group ${group.id} has an invalid kind.` });
      }
      const members = new Set<string>();
      for (const roomId of group.members) {
        if (members.has(roomId)) issues.push({ rule: 'GROUP', code: 'DUPLICATE_GROUP_MEMBER', message: `Group ${group.id} repeats a room.` });
        members.add(roomId);
        if (!roomIds.has(roomId)) issues.push({ rule: 'GROUP', code: 'GROUP_MEMBER_NOT_IN_LAYOUT', message: `Group ${group.id} references a room that is missing or archived.` });
      }
      if (members.size < 2) issues.push({ rule: 'GROUP', code: 'GROUP_TOO_SMALL', message: `Group ${group.id} must keep at least two rooms or be deleted.` });
    }
    for (const id of existingIds) {
      if (!seen.has(id)) issues.push({ rule: 'GROUP', code: 'GROUP_MISSING_FROM_SNAPSHOT', message: `Existing group ${id} must remain in the draft or be marked deleted.` });
    }
    return issues;
  }

  private async validateAssetSnapshot(
    client: Pool | PoolClient,
    floorId: string,
    assets: LayoutAssetInput[],
    rooms: LayoutRoomInput[],
    context: FloorContext,
  ): Promise<RuleIssue[]> {
    const issues: RuleIssue[] = [];
    const currentAssets = await this.readAssets(client, floorId);
    const currentById = new Map(currentAssets.map((asset) => [asset.asset_id, asset]));
    const roomById = new Map(rooms.map((room) => [room.room_id, room]));
    const seen = new Set<string>();

    for (const asset of assets) {
      if (seen.has(asset.asset_id)) {
        issues.push({ rule: 'R8', code: 'DUPLICATE_ASSET_ID', message: `Asset ${asset.asset_id} appears more than once.`, asset_id: asset.asset_id });
      }
      seen.add(asset.asset_id);
      const current = currentById.get(asset.asset_id);
      if (asset.is_new ? current != null : current == null) {
        issues.push({
          rule: 'R8', code: asset.is_new ? 'ASSET_ID_ALREADY_EXISTS' : 'ASSET_NOT_FOUND',
          message: asset.is_new ? `Asset ID ${asset.asset_id} already exists.` : `Asset ${asset.asset_id} is not active on this floor.`,
          asset_id: asset.asset_id,
        });
      }
      if (current && current.room_id !== asset.room_id) {
        issues.push({ rule: 'R8', code: 'ASSET_ROOM_CHANGE_NOT_ALLOWED', message: `Asset ${asset.code ?? asset.asset_id} cannot be moved to another room.`, room_id: asset.room_id, asset_id: asset.asset_id });
      }
      if (asset.is_new && asset.state === 'deleted') {
        issues.push({ rule: 'R8', code: 'NEW_ASSET_DELETED', message: 'A new asset cannot also be deleted.', room_id: asset.room_id, asset_id: asset.asset_id });
      }
      const room = roomById.get(asset.room_id);
      if (!room || room.state === 'deleted') {
        if (asset.state !== 'deleted') {
          issues.push({ rule: 'R7', code: 'ASSET_ROOM_NOT_IN_LAYOUT', message: `Asset ${asset.code ?? asset.asset_id} references a room that is missing or archived.`, room_id: asset.room_id, asset_id: asset.asset_id });
        }
      }
    }

    for (const current of currentAssets) {
      if (seen.has(current.asset_id)) continue;
      const room = roomById.get(current.room_id);
      if (room?.state === 'deleted' && room.confirm_delete) continue;
      issues.push({
        rule: 'R8', code: 'ASSET_MISSING_FROM_SNAPSHOT',
        message: `Asset ${current.code ?? current.asset_id} must remain in the full asset snapshot or be marked deleted.`,
        room_id: current.room_id, asset_id: current.asset_id,
      });
    }

    const catalog = await this.readAssetTypes(client);
    const policy = await this.readAssetPolicy(client);
    const ruleRooms = rooms.map(assetRuleRoom);
    const previousRooms = context.rooms.map(assetRuleRoom);
    const ruleIssues = validateAssetLayout(
      ruleRooms,
      assets,
      catalog,
      policy,
      previousRooms,
      currentAssets,
    );
    issues.push(...ruleIssues.map((entry) => ({
      rule: entry.rule, code: entry.code, message: entry.message,
      room_id: entry.room_id, room_code: entry.room_code, asset_id: entry.asset_id,
    })));
    return deduplicateIssues(issues);
  }

  private async readAssetTypes(client: Pool | PoolClient) {
    const result = await client.query<QueryResultRow & AssetRuleType & {
      id: string; name: string; category: string; default_height_m: number | null;
      shape: string; icon_key: string | null; countable: boolean; attributes_schema: Record<string, unknown>;
    }>(`SELECT id,code,name,category,
        default_width_m::double precision AS default_width_m,default_depth_m::double precision AS default_depth_m,
        default_height_m::double precision AS default_height_m,min_width_m::double precision AS min_width_m,
        max_width_m::double precision AS max_width_m,min_depth_m::double precision AS min_depth_m,
        max_depth_m::double precision AS max_depth_m,shape,icon_key,resizable,rotatable,countable,attributes_schema
      FROM facility.asset_type ORDER BY category,code`);
    return result.rows;
  }

  private async readAssetPolicy(client: Pool | PoolClient): Promise<CollisionPolicy> {
    const result = await client.query<{ key: string; value: unknown }>(
      `SELECT key,value FROM facility.app_parameter WHERE key=ANY($1::text[])`,
      [['layout.asset_overlap_matrix', 'layout.min_asset_gap_m']],
    );
    const values = new Map(result.rows.map((row) => [row.key, row.value]));
    const matrix = values.get('layout.asset_overlap_matrix');
    const allowedOverlap: Record<string, Record<string, boolean>> = {};
    if (isRecord(matrix)) {
      for (const [source, targets] of Object.entries(matrix)) {
        if (!isRecord(targets)) continue;
        allowedOverlap[source] = Object.fromEntries(
          Object.entries(targets).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
        );
      }
    }
    const minGap = Number(values.get('layout.min_asset_gap_m') ?? 0);
    return { minGapM: Number.isFinite(minGap) && minGap >= 0 ? minGap : 0, allowedOverlap };
  }

  private async readAssets(client: Pool | PoolClient, floorId: string): Promise<LayoutAssetInput[]> {
    const result = await client.query<QueryResultRow & LayoutAssetInput>(`
      SELECT a.id AS asset_id,a.room_id,at.code AS asset_type,a.code,a.quantity,a.attributes,
        p.x::double precision AS x,p.y::double precision AS y,
        p.rotation_deg::double precision AS rotation_deg,p.width_m::double precision AS width_m,
        p.depth_m::double precision AS depth_m,p.z_order,'placed'::text AS state,false AS is_new
      FROM facility.asset a
      JOIN facility.room r ON r.id=a.room_id
      JOIN facility.asset_type at ON at.id=a.asset_type_id
      JOIN facility.layout_version lv ON lv.id=(
        SELECT current.id FROM facility.layout_version current
        WHERE current.floor_id=r.floor_id ORDER BY current.version DESC LIMIT 1
      )
      JOIN facility.asset_placement p ON p.asset_id=a.id AND p.layout_version_id=lv.id
      WHERE r.floor_id=$1 AND a.status='active'
      ORDER BY r.code,at.code,a.code,a.id`, [floorId]);
    return result.rows.map((row) => ({
      ...row,
      x: Number(row.x), y: Number(row.y),
      rotation_deg: Number(row.rotation_deg), width_m: Number(row.width_m), depth_m: Number(row.depth_m),
      quantity: Number(row.quantity), z_order: Number(row.z_order),
      attributes: row.attributes ?? {}, is_new: false,
    }));
  }

  private async applyAssetLayout(
    client: PoolClient,
    floorId: string,
    assets: LayoutAssetInput[],
    layoutVersionId: string,
  ) {
    for (const asset of assets) {
      if (asset.state === 'deleted') {
        if (!asset.is_new) {
          await client.query("UPDATE facility.asset SET status='archived' WHERE id=$1 AND room_id IN (SELECT id FROM facility.room WHERE floor_id=$2)", [asset.asset_id, floorId]);
        }
        continue;
      }
      const type = await client.query<{ id: string }>('SELECT id FROM facility.asset_type WHERE code=$1', [asset.asset_type]);
      if (!type.rowCount) throw new BadRequestException(`Unknown asset type '${asset.asset_type}'.`);
      if (asset.is_new) {
        await client.query(`INSERT INTO facility.asset(id,asset_type_id,room_id,code,quantity,status,attributes)
          VALUES($1,$2,$3,$4,$5,'active',$6::jsonb)`, [
          asset.asset_id, type.rows[0]!.id, asset.room_id, asset.code ?? null, asset.quantity,
          JSON.stringify(asset.attributes ?? {}),
        ]);
      } else {
        const updated = await client.query(`UPDATE facility.asset SET asset_type_id=$2,code=$3,quantity=$4,attributes=$5::jsonb
          WHERE id=$1 AND room_id IN (SELECT id FROM facility.room WHERE floor_id=$6) AND status='active' RETURNING id`, [
          asset.asset_id, type.rows[0]!.id, asset.code ?? null, asset.quantity,
          JSON.stringify(asset.attributes ?? {}), floorId,
        ]);
        if (!updated.rowCount) {
          throw new ConflictException({ code: 'ASSET_SCOPE_CHANGED', asset_id: asset.asset_id, message: 'An asset in this draft no longer belongs to this floor.' });
        }
      }
      await client.query(`INSERT INTO facility.asset_placement(
          asset_id,x,y,rotation_deg,width_m,depth_m,z_order,layout_version_id
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [
        asset.asset_id, asset.x, asset.y, asset.rotation_deg, asset.width_m, asset.depth_m, asset.z_order, layoutVersionId,
      ]);
    }
  }

  private async applyRoomGroups(client: PoolClient, floorId: string, groups: LayoutGroupInput[], rooms: LayoutRoomInput[]) {
    const oldGroups = await this.readGroups(client, floorId);
    const oldPairs = adjacencyPairs(oldGroups);
    const newPairs = adjacencyPairs(groups.filter((group) => !group.deleted));
    for (const [key, pair] of oldPairs) {
      if (!newPairs.has(key) && pair.source_notation) {
        await client.query('DELETE FROM facility.room_adjacency WHERE room_a_id=$1 AND room_b_id=$2 AND source_notation IS NOT NULL', [pair.room_a_id, pair.room_b_id]);
      }
    }
    for (const group of groups) {
      if (group.deleted) {
        await client.query('DELETE FROM facility.room_group WHERE id=$1 AND floor_id=$2', [group.id, floorId]);
        continue;
      }
      if (group.is_new) {
        await client.query('INSERT INTO facility.room_group(id,floor_id,kind,source_notation) VALUES($1,$2,$3,$4)', [group.id, floorId, group.kind, `editor:${group.id}`]);
      } else {
        await client.query('UPDATE facility.room_group SET kind=$3 WHERE id=$1 AND floor_id=$2', [group.id, floorId, group.kind]);
      }
      await client.query('DELETE FROM facility.room_group_member WHERE group_id=$1', [group.id]);
      for (const [sortOrder, roomId] of group.members.entries()) {
        await client.query('INSERT INTO facility.room_group_member(group_id,room_id,sort_order) VALUES($1,$2,$3)', [group.id, roomId, sortOrder]);
      }
    }
    const sourceByGroup = new Map(oldGroups.map((group) => [group.id, group.source_notation ?? null]));
    const roomIds = new Set(rooms.filter((room) => room.state !== 'deleted').map((room) => room.room_id));
    for (const group of groups.filter((item) => !item.deleted && item.kind === 'adjacent')) {
      const source = sourceByGroup.get(group.id) ?? null;
      for (let index = 0; index < group.members.length - 1; index += 1) {
        const left = group.members[index]!; const right = group.members[index + 1]!;
        if (!roomIds.has(left) || !roomIds.has(right)) continue;
        const [roomAId, roomBId] = left < right ? [left, right] : [right, left];
        await client.query(`INSERT INTO facility.room_adjacency(room_a_id,room_b_id,source_notation,verified)
          VALUES($1,$2,$3,true) ON CONFLICT(room_a_id,room_b_id) DO UPDATE SET
          source_notation=COALESCE(EXCLUDED.source_notation,facility.room_adjacency.source_notation),verified=true`, [roomAId, roomBId, source]);
      }
    }
  }

  private async snapshotRoomTiles(client: PoolClient, datasetId: string, _floorId: string) {
    await client.query(`DELETE FROM facility.room_geometry_snapshot s WHERE s.dataset_version_id=$1
      AND NOT EXISTS (
        SELECT 1 FROM facility.room_geometry g JOIN facility.room r ON r.id=g.room_id
        WHERE g.room_id=s.room_id AND g.valid_to IS NULL AND g.geom_4326 IS NOT NULL AND r.status='active'
      )`, [datasetId]);
    await client.query(`INSERT INTO facility.room_geometry_snapshot(
      room_id,dataset_version_id,floor_id,building_id,layout_version_id,room_code,room_name,
      room_type_code,room_type_color,capacity,position_note,room_status,x,y,width_m,depth_m,
      geom_local,geom_4326,is_synthetic
    )
    SELECT r.id,$1,r.floor_id,r.building_id,g.layout_version_id,r.code,r.name,rt.code,rt.color,
      r.capacity,r.position_note,r.status,g.x,g.y,g.width_m,g.depth_m,g.geom_local,g.geom_4326,g.is_synthetic
    FROM facility.room_geometry g
    JOIN facility.room r ON r.id=g.room_id AND r.status='active'
    JOIN facility.room_type rt ON rt.id=r.room_type_id
    WHERE g.valid_to IS NULL AND g.geom_4326 IS NOT NULL
    ON CONFLICT(room_id,dataset_version_id) DO UPDATE SET
      floor_id=EXCLUDED.floor_id,building_id=EXCLUDED.building_id,layout_version_id=EXCLUDED.layout_version_id,
      room_code=EXCLUDED.room_code,room_name=EXCLUDED.room_name,room_type_code=EXCLUDED.room_type_code,
      room_type_color=EXCLUDED.room_type_color,capacity=EXCLUDED.capacity,position_note=EXCLUDED.position_note,
      room_status=EXCLUDED.room_status,x=EXCLUDED.x,y=EXCLUDED.y,width_m=EXCLUDED.width_m,
      depth_m=EXCLUDED.depth_m,geom_local=EXCLUDED.geom_local,geom_4326=EXCLUDED.geom_4326,is_synthetic=EXCLUDED.is_synthetic`, [datasetId]);
  }

  private async activeDataset(client: Pool | PoolClient = this.db, lock = false) {
    const result = await client.query<{ id: string; version: string }>(
      `SELECT id,version FROM facility.dataset_version WHERE status='published' LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    );
    if (!result.rowCount) throw new ConflictException({ code: 'DATASET_UNAVAILABLE', message: 'There is no published dataset.' });
    return result.rows[0]!;
  }

  private async audit(client: PoolClient, actor: string, action: string, targetId: string,
    result: 'success' | 'rejected' | 'failed', details: Record<string, unknown>) {
    await client.query(`INSERT INTO facility.audit_log(actor,action,target_type,target_id,correlation_id,result,details)
      VALUES($1,$2,'floor_layout',$3,$4,$5,$6::jsonb)`, [actor, action, targetId, randomUUID(), result, JSON.stringify(details)]);
  }
}

function validatePayload(body: FloorLayoutPayload) {
  if (!body || !Number.isInteger(body.expected_version) || body.expected_version < 0) {
    throw new BadRequestException('expected_version must be a non-negative integer.');
  }
  if (!Array.isArray(body.rooms) || body.rooms.length > 500) throw new BadRequestException('rooms must be an array with at most 500 entries.');
  for (const room of body.rooms) {
    if (!room || !isUuid(room.room_id)) throw new BadRequestException('Every room needs a UUID room_id.');
    if (typeof room.code !== 'string' || !room.code.trim() || room.code.length > 80) throw new BadRequestException('Every room needs a code of 1 to 80 characters.');
    if (typeof room.room_type !== 'string' || !room.room_type.trim()) throw new BadRequestException(`Room ${room.code} needs a room_type.`);
    if (typeof room.name !== 'string' || !room.name.trim() || room.name.length > 200) throw new BadRequestException(`Room ${room.code} needs a name of 1 to 200 characters.`);
    if (!['placed', 'unplaced', 'deleted'].includes(room.state)) throw new BadRequestException(`Room ${room.code} has an invalid state.`);
    if (room.capacity != null && (!Number.isInteger(room.capacity) || room.capacity < 0)) throw new BadRequestException(`Room ${room.code} has an invalid capacity.`);
    if (room.attributes != null && (!isRecord(room.attributes) || JSON.stringify(room.attributes).length > 32_768)) {
      throw new BadRequestException(`Room ${room.code} attributes must be a JSON object no larger than 32 KB.`);
    }
    if (room.state === 'placed' && !roomRect(room)) throw new BadRequestException(`Placed room ${room.code} needs a valid local rectangle.`);
  }
  if (body.groups !== undefined) {
    if (!Array.isArray(body.groups) || body.groups.length > 200) throw new BadRequestException('groups must be an array with at most 200 entries.');
    for (const group of body.groups) {
      if (!group || !isUuid(group.id)) throw new BadRequestException('Every group needs a UUID id.');
      if (!['adjacent', 'connected', 'other'].includes(group.kind)) throw new BadRequestException(`Group ${group.id} has an invalid kind.`);
      if (!Array.isArray(group.members) || group.members.length > 500 || group.members.some((id) => !isUuid(id))) {
        throw new BadRequestException(`Group ${group.id} needs a list of room UUIDs.`);
      }
      if (group.is_new !== undefined && typeof group.is_new !== 'boolean') throw new BadRequestException(`Group ${group.id} has an invalid is_new flag.`);
      if (group.deleted !== undefined && typeof group.deleted !== 'boolean') throw new BadRequestException(`Group ${group.id} has an invalid deleted flag.`);
    }
  }
  if (body.assets !== undefined) {
    if (!Array.isArray(body.assets) || body.assets.length > 2000) throw new BadRequestException('assets must be an array with at most 2000 entries.');
    for (const asset of body.assets) {
      if (!asset || !isUuid(asset.asset_id) || !isUuid(asset.room_id)) throw new BadRequestException('Every asset needs UUID asset_id and room_id values.');
      if (typeof asset.asset_type !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{0,31}$/i.test(asset.asset_type.trim())) throw new BadRequestException(`Asset ${asset.asset_id} needs a valid asset type code.`);
      if (!['placed', 'deleted'].includes(asset.state)) throw new BadRequestException(`Asset ${asset.asset_id} has an invalid state.`);
      if (asset.code != null && (typeof asset.code !== 'string' || asset.code.length > 80)) throw new BadRequestException(`Asset ${asset.asset_id} code must be at most 80 characters.`);
      if (!Number.isInteger(asset.quantity) || asset.quantity < 1 || asset.quantity > 100_000) throw new BadRequestException(`Asset ${asset.asset_id} has an invalid quantity.`);
      if (asset.attributes != null && (!isRecord(asset.attributes) || JSON.stringify(asset.attributes).length > 32_768)) {
        throw new BadRequestException(`Asset ${asset.asset_id} attributes must be a JSON object no larger than 32 KB.`);
      }
      if (!Number.isInteger(asset.z_order)) throw new BadRequestException(`Asset ${asset.asset_id} needs an integer z_order.`);
      if (![asset.x, asset.y, asset.width_m, asset.depth_m, asset.rotation_deg].every(Number.isFinite)
        || asset.width_m <= 0 || asset.depth_m <= 0 || Math.abs(asset.rotation_deg) > 3600) {
        throw new BadRequestException(`Asset ${asset.asset_id} needs finite, positive geometry and rotation within 3600 degrees.`);
      }
      if (asset.is_new !== undefined && typeof asset.is_new !== 'boolean') throw new BadRequestException(`Asset ${asset.asset_id} has an invalid is_new flag.`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function adjacencyPairs(groups: LayoutGroupInput[]) {
  const pairs = new Map<string, { room_a_id: string; room_b_id: string; source_notation: string | null }>();
  for (const group of groups.filter((item) => !item.deleted && item.kind === 'adjacent')) {
    for (let index = 0; index < group.members.length - 1; index += 1) {
      const left = group.members[index]!; const right = group.members[index + 1]!;
      const [room_a_id, room_b_id] = left < right ? [left, right] : [right, left];
      const key = `${room_a_id}:${room_b_id}`;
      if (!pairs.has(key)) pairs.set(key, { room_a_id, room_b_id, source_notation: group.source_notation ?? null });
    }
  }
  return pairs;
}

function validateBuildingConfig(body: BuildingLayoutConfigPayload) {
  if (!body || !['x', 'y', 'both'].includes(body.move_axis)) throw new BadRequestException('move_axis must be x, y, or both.');
  if (body.room_depth_m !== null && (!Number.isFinite(body.room_depth_m) || body.room_depth_m <= 0 || body.room_depth_m > 100)) {
    throw new BadRequestException('room_depth_m must be null or a positive measurement up to 100 m.');
  }
  if (!Number.isFinite(body.grid_m) || body.grid_m <= 0 || body.grid_m > 10) throw new BadRequestException('grid_m must be greater than 0 and at most 10 m.');
  if (!Number.isFinite(body.snap_threshold_px) || body.snap_threshold_px < 0 || body.snap_threshold_px > 50) throw new BadRequestException('snap_threshold_px must be between 0 and 50 px.');
  if (!Number.isFinite(body.min_room_gap_m) || body.min_room_gap_m < 0 || body.min_room_gap_m > 100) throw new BadRequestException('min_room_gap_m must be between 0 and 100 m.');
  if (typeof body.allow_shared_wall !== 'boolean') throw new BadRequestException('allow_shared_wall must be boolean.');
}

function roomRect(room: LayoutRoomInput): Rect | null {
  const values = [room.x, room.y, room.width_m, room.depth_m];
  if (values.some((value) => value == null || !Number.isFinite(value))) return null;
  const [x, y, width, height] = values as number[];
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function assetRuleRoom(room: LayoutRoomInput): AssetRuleRoom {
  return {
    room_id: room.room_id, code: room.code, state: room.state,
    width_m: room.width_m ?? null, depth_m: room.depth_m ?? null,
  };
}

function rectGap(a: Rect, b: Rect): number {
  const dx = Math.max(0, Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width)));
  const dy = Math.max(0, Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height)));
  return Math.hypot(dx, dy);
}

function polygonBoundary(value: unknown): Boundary | null {
  if (!value || typeof value !== 'object' || !('coordinates' in value)) return null;
  const geometry = value as { type?: string; coordinates?: unknown };
  if (geometry.type !== 'Polygon' || !Array.isArray(geometry.coordinates) || !Array.isArray(geometry.coordinates[0])) return null;
  const points: Point[] = [];
  for (const point of geometry.coordinates[0]) {
    if (!Array.isArray(point) || typeof point[0] !== 'number' || typeof point[1] !== 'number') return null;
    points.push({ x: point[0], y: point[1] });
  }
  return points.length >= 4 ? points : null;
}

function nullableNumber(value: unknown): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function issue(rule: string, code: string, message: string, room: LayoutRoomInput): RuleIssue {
  return { rule, code, message, room_id: room.room_id, room_code: room.code };
}

function deduplicateIssues(issues: RuleIssue[]): RuleIssue[] {
  const unique = new Map(issues.map((entry) => [`${entry.code}:${entry.room_id ?? ''}:${entry.message}`, entry]));
  return [...unique.values()];
}

function assertExpectedVersion(expected: number, current: number) {
  if (!Number.isInteger(expected) || expected < 0) throw new BadRequestException('expected_version must be a non-negative integer.');
  if (expected !== current) {
    throw new ConflictException({ code: 'LAYOUT_VERSION_CONFLICT', expected_version: expected, current_version: current, message: 'The floor layout changed. Reload and compare before saving.' });
  }
}

function requirePermission(actor: EditorActor, permission: string) {
  if (!actor.permissions.includes(permission)) throw new ForbiddenException({ code: 'EDITOR_PERMISSION_REQUIRED', message: `Missing permission: ${permission}` });
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function assertUuid(value: string, name: string) {
  if (!isUuid(value)) throw new BadRequestException(`${name} must be a UUID.`);
}

