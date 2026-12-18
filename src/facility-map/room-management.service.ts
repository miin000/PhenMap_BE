import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { FACILITY_DB } from './database.js';
import type { EditorActor } from './editor-auth.guard.js';
import { FacilityEditorService } from './facility-editor.service.js';

export type RoomTypeInput = {
  code: string;
  name: string;
  color: string;
  fixed_depth: boolean;
  width_resizable: boolean;
  min_width_m: number | null;
  max_width_m: number | null;
  has_capacity: boolean;
  sort_order: number;
};

@Injectable()
export class RoomManagementService {
  constructor(
    @Inject(FACILITY_DB) private readonly db: Pool,
    private readonly facilityEditor: FacilityEditorService,
  ) {}

  async listRoomTypes(actor: EditorActor) {
    requirePermission(actor, 'layout.edit');
    const result = await this.db.query(`SELECT id,code,name,color,fixed_depth,width_resizable,
        min_width_m::double precision AS min_width_m,max_width_m::double precision AS max_width_m,has_capacity,sort_order
      FROM facility.room_type ORDER BY sort_order,code`);
    return { room_types: result.rows };
  }

  async createRoomType(body: RoomTypeInput, actor: EditorActor) {
    requirePermission(actor, 'config.edit');
    validateRoomType(body);
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const created = await client.query(`INSERT INTO facility.room_type
        (code,name,color,fixed_depth,width_resizable,min_width_m,max_width_m,has_capacity,sort_order)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
        RETURNING id,code,name,color,fixed_depth,width_resizable,min_width_m::double precision AS min_width_m,
          max_width_m::double precision AS max_width_m,has_capacity,sort_order`, [
        body.code.trim().toUpperCase(), body.name.trim(), body.color.toUpperCase(), body.fixed_depth,
        body.width_resizable, body.min_width_m, body.max_width_m, body.has_capacity, body.sort_order,
      ]);
      await this.audit(client, actor.sub, 'room_type.create', created.rows[0]!.id, { code: created.rows[0]!.code });
      await this.emit(client, created.rows[0]!.id, { operation: 'create', code: created.rows[0]!.code });
      await client.query('COMMIT');
      return created.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapUniqueError(error);
    } finally { client.release(); }
  }

  async updateRoomType(id: string, body: Partial<RoomTypeInput>, actor: EditorActor) {
    assertUuid(id, 'roomTypeId');
    requirePermission(actor, 'config.edit');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<QueryResultRow & RoomTypeInput & { id: string }>(
        `SELECT id,code,name,color,fixed_depth,width_resizable,min_width_m::double precision AS min_width_m,
          max_width_m::double precision AS max_width_m,has_capacity,sort_order
         FROM facility.room_type WHERE id=$1 FOR UPDATE`, [id]);
      const old = current.rows[0];
      if (!old) throw new NotFoundException('Room type not found.');
      const normalizedOld = { ...old,
        min_width_m: old.min_width_m == null ? null : Number(old.min_width_m),
        max_width_m: old.max_width_m == null ? null : Number(old.max_width_m),
        sort_order: Number(old.sort_order),
      } as RoomTypeInput;
      const next = { ...normalizedOld, ...body } as RoomTypeInput;
      validateRoomType(next);
      const tileChanged = old.code !== next.code.trim().toUpperCase() || old.color !== next.color.toUpperCase();
      const update = await client.query(`UPDATE facility.room_type SET code=$2,name=$3,color=$4,fixed_depth=$5,
        width_resizable=$6,min_width_m=$7,max_width_m=$8,has_capacity=$9,sort_order=$10 WHERE id=$1
        RETURNING id,code,name,color,fixed_depth,width_resizable,min_width_m::double precision AS min_width_m,
          max_width_m::double precision AS max_width_m,has_capacity,sort_order`, [
        id, next.code.trim().toUpperCase(), next.name.trim(), next.color.toUpperCase(), next.fixed_depth,
        next.width_resizable, next.min_width_m, next.max_width_m, next.has_capacity, next.sort_order,
      ]);
      let datasetVersion: string | null = null;
      if (tileChanged) datasetVersion = await publishRoomTypeTileSnapshot(client, this.facilityEditor, id, actor.sub, old.code);
      await this.audit(client, actor.sub, 'room_type.update', id, { changed_tile_fields: tileChanged, dataset_version: datasetVersion });
      await this.emit(client, id, { operation: 'update', dataset_version: datasetVersion });
      await client.query('COMMIT');
      return { ...update.rows[0], dataset_version: datasetVersion };
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapUniqueError(error);
    } finally { client.release(); }
  }

  async deleteRoomType(id: string, actor: EditorActor) {
    assertUuid(id, 'roomTypeId');
    requirePermission(actor, 'config.edit');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{ id: string; code: string }>('SELECT id,code FROM facility.room_type WHERE id=$1 FOR UPDATE', [id]);
      const type = current.rows[0];
      if (!type) throw new NotFoundException('Room type not found.');
      const refs = await client.query<{ rooms: number; templates: number }>(`
        SELECT (SELECT count(*)::integer FROM facility.room WHERE room_type_id=$1) AS rooms,
          (SELECT count(*)::integer FROM facility.room_template WHERE room_type_id=$1) AS templates`, [id]);
      if (Number(refs.rows[0]?.rooms ?? 0) || Number(refs.rows[0]?.templates ?? 0)) {
        throw new ConflictException({ code: 'ROOM_TYPE_IN_USE', message: `Room type ${type.code} is still referenced.`, impact: refs.rows[0] });
      }
      await client.query('DELETE FROM facility.room_type WHERE id=$1', [id]);
      await this.audit(client, actor.sub, 'room_type.delete', id, { code: type.code });
      await this.emit(client, id, { operation: 'delete', code: type.code });
      await client.query('COMMIT');
      return { id, deleted: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async getRoom(roomId: string) {
    assertUuid(roomId, 'roomId');
    const result = await this.db.query<QueryResultRow & {
      id: string; building_code: string; building_name: string; floor_id: string; floor_level: number;
      floor_name: string; code: string; room_name: string; room_type: string; room_type_name: string;
      room_color: string; capacity: number | null; position_note: string | null;
      attributes: Record<string, unknown>; status: string; asset_count: number; report_count: number;
    }>(`SELECT r.id,b.code AS building_code,b.name AS building_name,f.id AS floor_id,f.level AS floor_level,f.name AS floor_name,
        r.code,r.name AS room_name,rt.code AS room_type,rt.name AS room_type_name,rt.color AS room_color,
        r.capacity,r.position_note,r.attributes,r.status,
        (SELECT count(*)::integer FROM facility.asset a WHERE a.room_id=r.id AND a.status<>'archived') AS asset_count,
        (SELECT count(*)::integer FROM report.room_asset_reference rr WHERE rr.room_id=r.id) AS report_count
      FROM facility.room r JOIN facility.building b ON b.id=r.building_id JOIN facility.floor f ON f.id=r.floor_id
      JOIN facility.room_type rt ON rt.id=r.room_type_id WHERE r.id=$1 AND r.status<>'archived'`, [roomId]);
    const room = result.rows[0];
    if (!room) throw new NotFoundException('Active room not found.');
    const groups = await this.db.query(`SELECT g.id,g.kind,
        COALESCE(jsonb_agg(jsonb_build_object('code',other.code,'id',other.id) ORDER BY m.sort_order)
          FILTER (WHERE other.id IS NOT NULL),'[]'::jsonb) AS members
      FROM facility.room_group_member own
      JOIN facility.room_group g ON g.id=own.group_id
      LEFT JOIN facility.room_group_member m ON m.group_id=g.id
      LEFT JOIN facility.room other ON other.id=m.room_id AND other.status<>'archived'
      WHERE own.room_id=$1 GROUP BY g.id ORDER BY g.created_at,g.id`, [roomId]);
    return { ...room, attributes: room.attributes ?? {}, groups: groups.rows };
  }

  private async audit(client: PoolClient, actor: string, action: string, targetId: string, details: Record<string, unknown>) {
    await client.query(`INSERT INTO facility.audit_log(actor,action,target_type,target_id,correlation_id,result,details)
      VALUES($1,$2,'room_type',$3,$4,'success',$5::jsonb)`, [actor, action, targetId, randomUUID(), JSON.stringify(details)]);
  }

  private async emit(client: PoolClient, id: string, payload: Record<string, unknown>) {
    const version = await client.query<{ version: number }>(`SELECT COALESCE(max(aggregate_version),0)::integer+1 AS version
      FROM facility.outbox_event WHERE event_type='facility.room_type.updated' AND aggregate_id=$1`, [id]);
    await client.query(`INSERT INTO facility.outbox_event(event_type,occurred_at,correlation_id,aggregate_id,aggregate_version,schema_version,payload)
      VALUES('facility.room_type.updated',now(),$1,$2,$3,1,$4::jsonb)`, [randomUUID(), id, version.rows[0]!.version, JSON.stringify(payload)]);
  }
}

async function publishRoomTypeTileSnapshot(client: PoolClient, facilityEditor: FacilityEditorService, roomTypeId: string,
  actor: string, oldCode: string): Promise<string> {
  const active = await client.query<{ id: string }>("SELECT id FROM facility.dataset_version WHERE status='published' FOR UPDATE");
  if (!active.rowCount) throw new ConflictException('There is no published map dataset.');
  const changeSetId = randomUUID(); const datasetId = randomUUID(); const at = new Date();
  await client.query(`INSERT INTO facility.change_set(id,title,status,created_by,draft_payload,published_at)
    VALUES($1,$2,'published',$3,$4::jsonb,$5)`, [changeSetId, `Room type map update ${oldCode}`, actor, JSON.stringify({ room_type_id: roomTypeId }), at]);
  await client.query(`INSERT INTO facility.dataset_version(id,version,source_name,source_checksum,status,change_set_id)
    VALUES($1,$2,'room-type-update',$3,'loading',$4)`, [datasetId, `room-type-${Date.now()}-${roomTypeId.slice(0, 8)}`, `room-type:${roomTypeId}:${Date.now()}`, changeSetId]);
  await facilityEditor.cloneLayoutDatasetSnapshot(client, active.rows[0]!.id, datasetId, at, changeSetId);
  await client.query(`UPDATE facility.room_geometry_snapshot s SET room_type_code=rt.code,room_type_color=rt.color
    FROM facility.room r JOIN facility.room_type rt ON rt.id=r.room_type_id
    WHERE s.room_id=r.id AND s.dataset_version_id=$1 AND rt.id=$2`, [datasetId, roomTypeId]);
  await client.query("UPDATE facility.dataset_version SET status='retired' WHERE id=$1", [active.rows[0]!.id]);
  await client.query("UPDATE facility.dataset_version SET status='published',published_at=$2 WHERE id=$1", [datasetId, at]);
  return datasetId;
}

function validateRoomType(value: RoomTypeInput) {
  if (!value || typeof value !== 'object') throw new BadRequestException('Room type fields are required.');
  if (typeof value.code !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{0,31}$/i.test(value.code.trim())) throw new BadRequestException('code must be 1 to 32 letters, digits, underscore, or hyphen.');
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 120) throw new BadRequestException('name must be 1 to 120 characters.');
  if (typeof value.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(value.color)) throw new BadRequestException('color must be a six-digit hex color.');
  for (const key of ['fixed_depth', 'width_resizable', 'has_capacity'] as const) {
    if (typeof value[key] !== 'boolean') throw new BadRequestException(`${key} must be boolean.`);
  }
  for (const key of ['min_width_m', 'max_width_m'] as const) {
    if (value[key] != null && (!Number.isFinite(value[key]) || value[key]! <= 0 || value[key]! > 100)) throw new BadRequestException(`${key} must be null or a positive value up to 100 m.`);
  }
  if (value.min_width_m != null && value.max_width_m != null && value.max_width_m < value.min_width_m) throw new BadRequestException('max_width_m must be at least min_width_m.');
  if (value.width_resizable && (value.min_width_m == null || value.max_width_m == null)) throw new BadRequestException('Resizable types need both width limits.');
  if (!Number.isInteger(value.sort_order) || value.sort_order < 0 || value.sort_order > 10_000) throw new BadRequestException('sort_order must be an integer between 0 and 10000.');
}

function requirePermission(actor: EditorActor, permission: string) {
  if (!actor.permissions.includes(permission)) throw new ForbiddenException({ code: 'EDITOR_PERMISSION_REQUIRED', message: `Missing permission: ${permission}` });
}

function assertUuid(value: string, name: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new BadRequestException(`${name} must be a UUID.`);
}

function mapUniqueError(error: unknown) {
  if (typeof error === 'object' && error !== null && 'code' in error && (error as { code: string }).code === '23505') {
    return new ConflictException({ code: 'ROOM_TYPE_CODE_EXISTS', message: 'A room type with this code already exists.' });
  }
  return error;
}
