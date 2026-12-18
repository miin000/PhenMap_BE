import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import { FACILITY_DB } from './database.js';
import type { EditorActor } from './editor-auth.guard.js';

export type AssetTypeInput = {
  code: string;
  name: string;
  category: string;
  default_width_m: number | null;
  default_depth_m: number | null;
  default_height_m: number | null;
  min_width_m: number | null;
  max_width_m: number | null;
  min_depth_m: number | null;
  max_depth_m: number | null;
  shape: 'rect' | 'circle' | 'icon';
  icon_key: string | null;
  resizable: boolean;
  rotatable: boolean;
  countable: boolean;
  attributes_schema: Record<string, unknown>;
};

const assetTypeFields = `id,code,name,category,
  default_width_m::double precision AS default_width_m,default_depth_m::double precision AS default_depth_m,
  default_height_m::double precision AS default_height_m,min_width_m::double precision AS min_width_m,
  max_width_m::double precision AS max_width_m,min_depth_m::double precision AS min_depth_m,
  max_depth_m::double precision AS max_depth_m,shape,icon_key,resizable,rotatable,countable,attributes_schema`;

@Injectable()
export class AssetManagementService {
  constructor(@Inject(FACILITY_DB) private readonly db: Pool) {}

  async listAssetTypes(actor: EditorActor) {
    requirePermission(actor, 'layout.edit');
    const result = await this.db.query(`SELECT ${assetTypeFields} FROM facility.asset_type ORDER BY category,code`);
    const status = await this.db.query<{ value: string }>(
      "SELECT value#>>'{}' AS value FROM facility.app_parameter WHERE key='assets.size_status'",
    );
    return { asset_types: result.rows, size_status: status.rows[0]?.value ?? 'TODO: verify dimensions' };
  }

  async createAssetType(body: AssetTypeInput, actor: EditorActor) {
    requirePermission(actor, 'config.edit');
    validateAssetType(body);
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const created = await client.query(`INSERT INTO facility.asset_type(
        code,name,category,default_width_m,default_depth_m,default_height_m,min_width_m,max_width_m,
        min_depth_m,max_depth_m,shape,icon_key,resizable,rotatable,countable,attributes_schema
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)
      RETURNING ${assetTypeFields}`, assetTypeValues(body));
      const type = created.rows[0]!;
      await this.audit(client, actor.sub, 'asset_type.create', type.id, { code: type.code });
      await this.emit(client, type.id, { operation: 'create', code: type.code });
      await client.query('COMMIT');
      return type;
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapUniqueError(error);
    } finally { client.release(); }
  }

  async updateAssetType(id: string, body: Partial<AssetTypeInput>, actor: EditorActor) {
    assertUuid(id, 'assetTypeId');
    requirePermission(actor, 'config.edit');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<QueryResultRow & AssetTypeInput & { id: string }>(
        `SELECT ${assetTypeFields} FROM facility.asset_type WHERE id=$1 FOR UPDATE`, [id],
      );
      const current = result.rows[0];
      if (!current) throw new NotFoundException('Asset type not found.');
      const next = normalizeAssetType({ ...current, ...body });
      validateAssetType(next);
      const updated = await client.query(`UPDATE facility.asset_type SET
        code=$2,name=$3,category=$4,default_width_m=$5,default_depth_m=$6,default_height_m=$7,
        min_width_m=$8,max_width_m=$9,min_depth_m=$10,max_depth_m=$11,shape=$12,icon_key=$13,
        resizable=$14,rotatable=$15,countable=$16,attributes_schema=$17::jsonb
        WHERE id=$1 RETURNING ${assetTypeFields}`, [id, ...assetTypeValues(next)]);
      const type = updated.rows[0]!;
      await this.audit(client, actor.sub, 'asset_type.update', id, { code: type.code });
      await this.emit(client, id, { operation: 'update', code: type.code });
      await client.query('COMMIT');
      return type;
    } catch (error) {
      await client.query('ROLLBACK');
      throw mapUniqueError(error);
    } finally { client.release(); }
  }

  async deleteAssetType(id: string, actor: EditorActor) {
    assertUuid(id, 'assetTypeId');
    requirePermission(actor, 'config.edit');
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string; code: string }>(
        'SELECT id,code FROM facility.asset_type WHERE id=$1 FOR UPDATE', [id],
      );
      const type = result.rows[0];
      if (!type) throw new NotFoundException('Asset type not found.');
      const refs = await client.query<{ assets: number; templates: number }>(`
        SELECT (SELECT count(*)::integer FROM facility.asset WHERE asset_type_id=$1) AS assets,
          (SELECT count(*)::integer FROM facility.template_asset WHERE asset_type_id=$1) AS templates`, [id]);
      if (Number(refs.rows[0]?.assets ?? 0) || Number(refs.rows[0]?.templates ?? 0)) {
        throw new ConflictException({
          code: 'ASSET_TYPE_IN_USE', message: `Asset type ${type.code} is still referenced.`, impact: refs.rows[0],
        });
      }
      await client.query('DELETE FROM facility.asset_type WHERE id=$1', [id]);
      await this.audit(client, actor.sub, 'asset_type.delete', id, { code: type.code });
      await this.emit(client, id, { operation: 'delete', code: type.code });
      await client.query('COMMIT');
      return { id, deleted: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  private async audit(client: PoolClient, actor: string, action: string, id: string, details: Record<string, unknown>) {
    await client.query(`INSERT INTO facility.audit_log(actor,action,target_type,target_id,correlation_id,result,details)
      VALUES($1,$2,'asset_type',$3,$4,'success',$5::jsonb)`, [actor, action, id, randomUUID(), JSON.stringify(details)]);
  }

  private async emit(client: PoolClient, id: string, payload: Record<string, unknown>) {
    const version = await client.query<{ version: number }>(`SELECT COALESCE(max(aggregate_version),0)::integer+1 AS version
      FROM facility.outbox_event WHERE event_type='facility.asset_type.updated' AND aggregate_id=$1`, [id]);
    await client.query(`INSERT INTO facility.outbox_event(event_type,occurred_at,correlation_id,aggregate_id,aggregate_version,schema_version,payload)
      VALUES('facility.asset_type.updated',now(),$1,$2,$3,1,$4::jsonb)`, [
      randomUUID(), id, version.rows[0]!.version, JSON.stringify(payload),
    ]);
  }
}

function assetTypeValues(value: AssetTypeInput) {
  return [
    value.code.trim().toUpperCase(), value.name.trim(), value.category.trim().toUpperCase(),
    value.default_width_m, value.default_depth_m, value.default_height_m, value.min_width_m, value.max_width_m,
    value.min_depth_m, value.max_depth_m, value.shape, value.icon_key?.trim() || null,
    value.resizable, value.rotatable, value.countable, JSON.stringify(value.attributes_schema),
  ];
}

function normalizeAssetType(value: AssetTypeInput): AssetTypeInput {
  return {
    ...value,
    default_width_m: nullableNumber(value.default_width_m),
    default_depth_m: nullableNumber(value.default_depth_m),
    default_height_m: nullableNumber(value.default_height_m),
    min_width_m: nullableNumber(value.min_width_m),
    max_width_m: nullableNumber(value.max_width_m),
    min_depth_m: nullableNumber(value.min_depth_m),
    max_depth_m: nullableNumber(value.max_depth_m),
    icon_key: value.icon_key ?? null,
    attributes_schema: value.attributes_schema ?? {},
  };
}

function validateAssetType(value: AssetTypeInput) {
  if (!value || typeof value !== 'object') throw new BadRequestException('Asset type fields are required.');
  if (typeof value.code !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{0,31}$/i.test(value.code.trim())) throw new BadRequestException('code must be 1 to 32 letters, digits, underscore, or hyphen.');
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 120) throw new BadRequestException('name must be 1 to 120 characters.');
  if (typeof value.category !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{0,31}$/i.test(value.category.trim())) throw new BadRequestException('category must be 1 to 32 letters, digits, underscore, or hyphen.');
  for (const key of ['default_width_m', 'default_depth_m', 'default_height_m', 'min_width_m', 'max_width_m', 'min_depth_m', 'max_depth_m'] as const) {
    const dimension = value[key];
    if (dimension != null && (!Number.isFinite(dimension) || dimension <= 0 || dimension > 100)) {
      throw new BadRequestException(`${key} must be null or a positive value up to 100 m.`);
    }
  }
  if (value.min_width_m != null && value.max_width_m != null && value.max_width_m < value.min_width_m) throw new BadRequestException('max_width_m must be at least min_width_m.');
  if (value.min_depth_m != null && value.max_depth_m != null && value.max_depth_m < value.min_depth_m) throw new BadRequestException('max_depth_m must be at least min_depth_m.');
  if (value.resizable && (value.min_width_m == null || value.max_width_m == null || value.min_depth_m == null || value.max_depth_m == null)) {
    throw new BadRequestException('Resizable asset types need minimum and maximum width and depth values.');
  }
  if (!['rect', 'circle', 'icon'].includes(value.shape)) throw new BadRequestException('shape must be rect, circle, or icon.');
  if (value.icon_key != null && (typeof value.icon_key !== 'string' || value.icon_key.length > 80)) throw new BadRequestException('icon_key must be null or at most 80 characters.');
  for (const key of ['resizable', 'rotatable', 'countable'] as const) {
    if (typeof value[key] !== 'boolean') throw new BadRequestException(`${key} must be boolean.`);
  }
  if (!isRecord(value.attributes_schema) || JSON.stringify(value.attributes_schema).length > 32_768) {
    throw new BadRequestException('attributes_schema must be a JSON object no larger than 32 KB.');
  }
}

function nullableNumber(value: unknown): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requirePermission(actor: EditorActor, permission: string) {
  if (!actor.permissions.includes(permission)) throw new ForbiddenException({ code: 'EDITOR_PERMISSION_REQUIRED', message: `Missing permission: ${permission}` });
}

function assertUuid(value: string, name: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new BadRequestException(`${name} must be a UUID.`);
}

function mapUniqueError(error: unknown) {
  if (typeof error === 'object' && error !== null && 'code' in error && (error as { code: string }).code === '23505') {
    return new ConflictException({ code: 'ASSET_TYPE_CODE_EXISTS', message: 'An asset type with this code already exists.' });
  }
  return error;
}
