import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { FACILITY_DB } from './database.js';
import type { EditorActor } from './editor-auth.guard.js';
import { parseRoomWorkbook, type StagedWorkbookRow } from './room-import-workbook.js';

type StageStatus = 'confirmed' | 'rejected';
type StageRecord = QueryResultRow & StagedWorkbookRow & { id: string; status: string; parsed: Record<string, unknown> };

@Injectable()
export class RoomImportService {
  constructor(@Inject(FACILITY_DB) private readonly db: Pool) {}

  async importWorkbook(sourceFile: string, buffer: Buffer, actor: EditorActor) {
    if (!/\.xlsx$/i.test(sourceFile)) throw new BadRequestException('Room imports require an .xlsx workbook.');
    let parsed: Awaited<ReturnType<typeof parseRoomWorkbook>>;
    try {
      parsed = await parseRoomWorkbook(buffer);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'The workbook could not be read.');
    }
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [parsed.source_sha256]);
      const existing = await client.query<{ id: string; status: string }>(
        'SELECT id,status FROM facility.room_import_batch WHERE source_sha256=$1 FOR UPDATE',
        [parsed.source_sha256],
      );
      if (existing.rowCount) {
        await client.query('COMMIT');
        return { batch_id: existing.rows[0]!.id, status: existing.rows[0]!.status, duplicate_upload: true, counts: parsed.counts };
      }
      const batchId = randomUUID();
      await client.query(`
        INSERT INTO facility.room_import_batch (id,source_file,source_sha256,created_by,status)
        VALUES ($1,$2,$3,$4,'staging')`, [batchId, sourceFile, parsed.source_sha256, actor.sub]);
      for (const row of [...parsed.rooms, ...parsed.groups, ...parsed.reviews]) {
        await this.insertStagedRow(client, batchId, row);
      }
      await this.audit(client, actor.sub, 'room_import.stage', 'room_import_batch', batchId, 'success', {
        source_file: sourceFile, sha256: parsed.source_sha256, counts: parsed.counts,
      });
      await client.query('COMMIT');
      return { batch_id: batchId, status: 'staging', duplicate_upload: false, counts: parsed.counts };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listBatches() {
    const result = await this.db.query(`
      SELECT b.id,b.source_file,b.status,b.created_by,b.created_at,
        count(r.id)::integer AS row_count,
        count(r.id) FILTER (WHERE r.status='pending')::integer AS pending_count,
        count(r.id) FILTER (WHERE r.status='confirmed')::integer AS confirmed_count,
        count(r.id) FILTER (WHERE r.status='rejected')::integer AS rejected_count
      FROM facility.room_import_batch b
      LEFT JOIN facility.room_import_row r ON r.batch_id=b.id
      GROUP BY b.id ORDER BY b.created_at DESC`);
    return result.rows;
  }

  async getBatch(batchId: string) {
    assertUuid(batchId, 'batchId');
    const batch = await this.db.query(`
      SELECT b.id,b.source_file,b.status,b.created_by,b.created_at,
        count(r.id)::integer AS row_count,
        count(r.id) FILTER (WHERE r.status='pending')::integer AS pending_count,
        count(r.id) FILTER (WHERE r.status='confirmed')::integer AS confirmed_count,
        count(r.id) FILTER (WHERE r.status='rejected')::integer AS rejected_count
      FROM facility.room_import_batch b
      LEFT JOIN facility.room_import_row r ON r.batch_id=b.id
      WHERE b.id=$1 GROUP BY b.id`, [batchId]);
    if (!batch.rowCount) throw new NotFoundException('Room import batch not found.');
    const rows = await this.db.query(`
      SELECT id,row_kind,source_sheet,source_row,raw_line,parsed,building_code,floor_level,
        room_code,room_type,group_key,room_name,capacity,position_note,issue,is_inferred,status
      FROM facility.room_import_row WHERE batch_id=$1
      ORDER BY CASE row_kind WHEN 'review' THEN 0 WHEN 'group' THEN 1 ELSE 2 END,
        building_code NULLS LAST,floor_level NULLS LAST,source_row`, [batchId]);
    return { ...batch.rows[0], rows: rows.rows };
  }

  async updateRow(batchId: string, rowId: string, body: {
    status?: StageStatus;
    corrections?: Record<string, unknown>;
  }, actor: EditorActor) {
    assertUuid(batchId, 'batchId');
    assertUuid(rowId, 'rowId');
    if (body.status && !['confirmed', 'rejected'].includes(body.status)) {
      throw new BadRequestException('A staging row status must be confirmed or rejected.');
    }
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const batch = await client.query('SELECT id FROM facility.room_import_batch WHERE id=$1 FOR UPDATE', [batchId]);
      if (!batch.rowCount) throw new NotFoundException('Room import batch not found.');
      const result = await client.query<StageRecord>(
        'SELECT * FROM facility.room_import_row WHERE id=$1 AND batch_id=$2 FOR UPDATE', [rowId, batchId],
      );
      const row = result.rows[0];
      if (!row) throw new NotFoundException('Room import row not found.');
      const corrected = applyCorrections(row, body.corrections ?? {});
      if (row.row_kind === 'review' && body.status === 'confirmed'
        && typeof corrected.parsed.reviewed_result !== 'string') {
        corrected.parsed.reviewed_result = 'Confirmed using documented workbook and section 17 defaults.';
      }
      await client.query(`
        UPDATE facility.room_import_row SET
          status=COALESCE($3,status), building_code=$4, floor_level=$5, room_code=$6,
          room_type=$7, group_key=$8, room_name=$9, capacity=$10, position_note=$11,
          parsed=$12::jsonb,issue=$13
        WHERE id=$1 AND batch_id=$2`, [
        rowId, batchId, body.status ?? null, corrected.building_code, corrected.floor_level,
        corrected.room_code, corrected.room_type, corrected.group_key, corrected.room_name,
        corrected.capacity, corrected.position_note, JSON.stringify(corrected.parsed), corrected.issue,
      ]);
      const materialized = await this.materializeConfirmedRows(client, batchId);
      if (body.status === 'confirmed' && (row.status !== 'confirmed' || Object.keys(body.corrections ?? {}).length > 0)) {
        await this.emitImportEvent(client, batchId, materialized);
      }
      await this.audit(client, actor.sub, 'room_import.row_update', 'room_import_row', rowId, 'success', {
        batch_id: batchId, status: body.status ?? row.status,
      });
      await client.query('COMMIT');
      return { row_id: rowId, status: body.status ?? row.status, materialized };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async confirmBatch(batchId: string, body: { confirm_all?: boolean; row_ids?: string[] }, actor: EditorActor) {
    assertUuid(batchId, 'batchId');
    if (body.confirm_all !== true && (!body.row_ids || body.row_ids.length === 0)) {
      throw new BadRequestException('Confirm selected rows or explicitly set confirm_all=true.');
    }
    if (body.row_ids?.some((id) => !isUuid(id))) throw new BadRequestException('row_ids must contain UUIDs.');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const batch = await client.query('SELECT id FROM facility.room_import_batch WHERE id=$1 FOR UPDATE', [batchId]);
      if (!batch.rowCount) throw new NotFoundException('Room import batch not found.');
      let changedCount = 0;
      if (body.confirm_all) {
        const updated = await client.query(`UPDATE facility.room_import_row SET status='confirmed',
          parsed=CASE WHEN row_kind='review' AND COALESCE(parsed->>'reviewed_result','')=''
            THEN parsed || jsonb_build_object('reviewed_result','Confirmed using documented workbook and section 17 defaults.')
            ELSE parsed END
          WHERE batch_id=$1 AND status<>'confirmed' RETURNING id`, [batchId]);
        changedCount = updated.rowCount ?? 0;
      } else {
        const updated = await client.query(`UPDATE facility.room_import_row SET status='confirmed'
          WHERE batch_id=$1 AND id=ANY($2::uuid[]) AND status<>'confirmed' RETURNING id`, [batchId, body.row_ids]);
        changedCount = updated.rowCount ?? 0;
      }
      const materialized = await this.materializeConfirmedRows(client, batchId);
      if (changedCount > 0) await this.emitImportEvent(client, batchId, materialized);
      await this.audit(client, actor.sub, 'room_import.batch_confirm', 'room_import_batch', batchId, 'success', {
        confirm_all: body.confirm_all === true, row_count: body.row_ids?.length ?? null,
      });
      await client.query('COMMIT');
      return { batch_id: batchId, status: materialized.batch_status, ...materialized };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertStagedRow(client: PoolClient, batchId: string, row: StagedWorkbookRow) {
    await client.query(`
      INSERT INTO facility.room_import_row (
        batch_id,row_kind,source_sheet,source_row,raw_line,parsed,building_code,floor_level,
        room_code,room_type,group_key,room_name,capacity,position_note,issue,is_inferred,status
      ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'pending')`, [
      batchId, row.row_kind, row.source_sheet, row.source_row, row.raw_line, JSON.stringify(row.parsed),
      row.building_code, row.floor_level, row.room_code, row.room_type, row.group_key,
      row.room_name, row.capacity, row.position_note, row.issue, row.is_inferred,
    ]);
  }

  private async materializeConfirmedRows(client: PoolClient, batchId: string) {
    const confirmedRooms = await client.query<StageRecord>(`
      SELECT * FROM facility.room_import_row
      WHERE batch_id=$1 AND row_kind='room' AND status='confirmed'
      ORDER BY source_row`, [batchId]);
    for (const row of confirmedRooms.rows) {
      if (!row.building_code || row.floor_level == null || !row.room_code || !row.room_type) {
        throw new ConflictException({ code: 'ROOM_IMPORT_ROW_INCOMPLETE', row_id: row.id, message: 'Confirmed room rows need building, floor, code and type.' });
      }
      const target = await client.query<{ floor_id: string; building_id: string; room_type_id: string }>(`
        SELECT f.id AS floor_id,b.id AS building_id,rt.id AS room_type_id
        FROM facility.building b
        JOIN facility.floor f ON f.building_id=b.id AND f.level=$2 AND f.status='active'
        JOIN facility.room_type rt ON rt.code=$3
        WHERE b.code=$1 AND b.status='active'`, [row.building_code, row.floor_level, row.room_type]);
      if (!target.rowCount) {
        throw new ConflictException({ code: 'ROOM_IMPORT_TARGET_MISSING', row_id: row.id, message: `No active floor/type exists for ${row.building_code} level ${row.floor_level} (${row.room_type}).` });
      }
      const sourceRef = `xlsx:${batchId}:${row.id}`;
      await client.query(`
        INSERT INTO facility.room (building_id,floor_id,code,room_type_id,name,capacity,position_note,status,source_ref)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'unplaced',$8)
        ON CONFLICT (building_id,code) DO UPDATE SET
          floor_id=EXCLUDED.floor_id,room_type_id=EXCLUDED.room_type_id,name=EXCLUDED.name,
          capacity=EXCLUDED.capacity,position_note=EXCLUDED.position_note
        WHERE facility.room.source_ref LIKE 'xlsx:%' AND facility.room.status='unplaced'`, [
        target.rows[0]!.building_id, target.rows[0]!.floor_id, row.room_code,
        target.rows[0]!.room_type_id, row.room_name ?? row.room_code, row.capacity,
        row.position_note, sourceRef,
      ]);
    }

    const confirmedGroups = await client.query<StageRecord>(`
      SELECT * FROM facility.room_import_row
      WHERE batch_id=$1 AND row_kind='group' AND status='confirmed'
      ORDER BY source_row`, [batchId]);
    for (const row of confirmedGroups.rows) {
      const parsed = row.parsed;
      const memberCodes = stringArray(parsed.member_codes);
      if (memberCodes.length < 2 || !row.building_code || row.floor_level == null || !row.group_key) continue;
      const stagedMembers = await client.query<{ status: string }>(`
        SELECT status FROM facility.room_import_row
        WHERE batch_id=$1 AND row_kind='room' AND building_code=$2 AND floor_level=$3
          AND room_code=ANY($4::text[])`, [batchId, row.building_code, row.floor_level, memberCodes]);
      if (stagedMembers.rowCount !== memberCodes.length) {
        throw new ConflictException({ code: 'ROOM_IMPORT_GROUP_MEMBER_MISSING', row_id: row.id, message: 'The group references a room code that is absent from the confirmed workbook rows.' });
      }
      if (stagedMembers.rows.some((member) => member.status !== 'confirmed')) continue;
      const members = await client.query<{ id: string; code: string; floor_id: string }>(`
        SELECT r.id,r.code,r.floor_id FROM facility.room r
        JOIN facility.building b ON b.id=r.building_id
        WHERE b.code=$1 AND r.floor_id=(SELECT f.id FROM facility.floor f
          JOIN facility.building fb ON fb.id=f.building_id WHERE fb.code=$1 AND f.level=$2)
          AND r.code=ANY($3::text[]) AND r.status<>'archived'`, [row.building_code, row.floor_level, memberCodes]);
      if (members.rowCount !== memberCodes.length) {
        throw new ConflictException({ code: 'ROOM_IMPORT_GROUP_MEMBER_NOT_CREATED', row_id: row.id, message: 'Every confirmed group member must have an unarchived room record before the group is created.' });
      }
      const memberByCode = new Map(members.rows.map((member) => [member.code, member]));
      const ordered = memberCodes.map((code) => memberByCode.get(code)).filter((member) => member !== undefined);
      if (ordered.length !== memberCodes.length) continue;
      const floorId = ordered[0]!.floor_id;
      const groupResult = await client.query<{ id: string }>(`
        INSERT INTO facility.room_group (floor_id,kind,source_notation,source_key)
        VALUES ($1,'adjacent',$2,$3)
        ON CONFLICT (floor_id,source_key) WHERE source_key IS NOT NULL
        DO UPDATE SET source_notation=EXCLUDED.source_notation
        RETURNING id`, [floorId, parsed.source_notation ?? null, `${batchId}:${row.group_key}`]);
      const groupId = groupResult.rows[0]!.id;
      await client.query('DELETE FROM facility.room_group_member WHERE group_id=$1', [groupId]);
      for (const [index, member] of ordered.entries()) {
        await client.query(`INSERT INTO facility.room_group_member(group_id,room_id,sort_order)
          VALUES($1,$2,$3)`, [groupId, member.id, index]);
      }
      if (row.position_note) {
        await client.query(`UPDATE facility.room SET position_note=$2
          WHERE id=ANY($1::uuid[]) AND source_ref LIKE $3`,
        [ordered.map((member) => member.id), row.position_note, `xlsx:${batchId}:%`]);
      }
      for (let index = 0; index < ordered.length - 1; index += 1) {
        const left = ordered[index]!.id;
        const right = ordered[index + 1]!.id;
        const [roomAId, roomBId] = left < right ? [left, right] : [right, left];
        await client.query(`INSERT INTO facility.room_adjacency(room_a_id,room_b_id,source_notation,verified)
          VALUES($1,$2,$3,true) ON CONFLICT(room_a_id,room_b_id) DO UPDATE SET
          source_notation=EXCLUDED.source_notation,verified=true`,
        [roomAId, roomBId, parsed.source_notation ?? null]);
      }
    }

    const [counts, typeCounts, pending] = await Promise.all([
      client.query<{ rooms: number; groups: number; adjacency: number }>(`
        SELECT
          (SELECT count(*)::integer FROM facility.room WHERE source_ref LIKE $1) AS rooms,
          (SELECT count(*)::integer FROM facility.room_group WHERE source_key LIKE $2) AS groups,
          (SELECT count(*)::integer FROM facility.room_adjacency ra
            WHERE ra.verified
              AND EXISTS (SELECT 1 FROM facility.room r WHERE r.id=ra.room_a_id AND r.source_ref LIKE $1)
              AND EXISTS (SELECT 1 FROM facility.room r WHERE r.id=ra.room_b_id AND r.source_ref LIKE $1)) AS adjacency`, [`xlsx:${batchId}:%`, `${batchId}:%`]),
      client.query<{ lt: number; ht: number; cv: number }>(`
        SELECT
          count(*) FILTER (WHERE rt.code='LT')::integer AS lt,
          count(*) FILTER (WHERE rt.code='HT')::integer AS ht,
          count(*) FILTER (WHERE rt.code='CV')::integer AS cv
        FROM facility.room r JOIN facility.room_type rt ON rt.id=r.room_type_id
        WHERE r.source_ref LIKE $1`, [`xlsx:${batchId}:%`]),
      client.query<{ pending: number; rejected: number }>(`
        SELECT count(*) FILTER (WHERE status='pending')::integer AS pending,
          count(*) FILTER (WHERE status='rejected')::integer AS rejected
        FROM facility.room_import_row WHERE batch_id=$1`, [batchId]),
    ]);
    const batchStatus = Number(pending.rows[0]?.pending ?? 0) === 0
      ? Number(pending.rows[0]?.rejected ?? 0) === 0 ? 'confirmed' : 'rejected'
      : 'staging';
    await client.query('UPDATE facility.room_import_batch SET status=$2 WHERE id=$1', [batchId, batchStatus]);
    return {
      ...counts.rows[0], room_types: typeCounts.rows[0],
      batch_status: batchStatus, pending_rows: pending.rows[0]?.pending ?? 0,
    };
  }

  private async audit(
    client: PoolClient, actor: string, action: string, targetType: string,
    targetId: string, result: 'success' | 'rejected' | 'failed', details: Record<string, unknown>,
  ) {
    await client.query(`INSERT INTO facility.audit_log(actor,action,target_type,target_id,correlation_id,result,details)
      VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`, [actor, action, targetType, targetId, randomUUID(), result, JSON.stringify(details)]);
  }

  private async emitImportEvent(
    client: PoolClient,
    batchId: string,
    materialized: { rooms: number; groups: number; adjacency: number },
  ) {
    const confirmed = await client.query<{ version: number }>(`
      SELECT count(*)::integer AS version FROM facility.room_import_row
      WHERE batch_id=$1 AND status='confirmed'`, [batchId]);
    await client.query(`INSERT INTO facility.outbox_event (
      event_type,occurred_at,correlation_id,aggregate_id,aggregate_version,schema_version,payload
    ) VALUES ('facility.layout_updated',transaction_timestamp(),$1,$2,$3,1,$4::jsonb)`, [
      randomUUID(), batchId, Math.max(1, confirmed.rows[0]?.version ?? 1),
      JSON.stringify({ batch_id: batchId, ...materialized }),
    ]);
  }
}

function applyCorrections(row: StageRecord, corrections: Record<string, unknown>) {
  const allowed = row.row_kind === 'room'
    ? ['building_code', 'floor_level', 'room_code', 'room_type', 'room_name', 'capacity', 'group_key', 'position_note']
    : row.row_kind === 'group'
      ? ['building_code', 'floor_level', 'group_key', 'position_note', 'member_codes', 'kind', 'source_notation']
      : ['building_code', 'floor_level', 'reviewed_result'];
  const unknown = Object.keys(corrections).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new BadRequestException(`Unsupported correction fields: ${unknown.join(', ')}.`);
  const parsed = { ...row.parsed, ...corrections };
  const text = (key: string, original: string | null) => {
    const value = corrections[key];
    if (value === undefined) return original;
    if (value === null || value === '') return null;
    if (typeof value !== 'string') throw new BadRequestException(`${key} must be a string.`);
    return value.trim();
  };
  const numericValue = (key: string, original: number | null) => {
    const value = corrections[key];
    if (value === undefined) return original;
    if (value === null) return null;
    const parsedValue = Number(value);
    if (!Number.isInteger(parsedValue) || parsedValue < 0) throw new BadRequestException(`${key} must be a non-negative integer.`);
    return parsedValue;
  };
  const memberCodes = corrections.member_codes;
  if (memberCodes !== undefined && (!Array.isArray(memberCodes) || memberCodes.length < 2
    || memberCodes.some((code) => typeof code !== 'string' || !code.trim()))) {
    throw new BadRequestException('member_codes must be an array of at least two room codes.');
  }
  const buildingCode = text('building_code', row.building_code)?.toUpperCase() ?? null;
  const floorLevel = numericValue('floor_level', row.floor_level);
  if (floorLevel != null && floorLevel < 1) throw new BadRequestException('floor_level must be a positive integer.');
  const roomCode = text('room_code', row.room_code);
  const roomType = text('room_type', row.room_type)?.toUpperCase() ?? null;
  if (roomType && !['LT', 'HT', 'CV', 'PM'].includes(roomType)) throw new BadRequestException('room_type must be LT, HT, CV or PM.');
  return {
    building_code: buildingCode,
    floor_level: floorLevel,
    room_code: roomCode,
    room_type: roomType,
    group_key: text('group_key', row.group_key),
    room_name: text('room_name', row.room_name),
    capacity: numericValue('capacity', row.capacity),
    position_note: text('position_note', row.position_note),
    issue: row.issue,
    parsed,
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function assertUuid(value: string, name: string) {
  if (!isUuid(value)) throw new BadRequestException(`${name} must be a UUID.`);
}
