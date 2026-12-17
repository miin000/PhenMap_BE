import { createHmac } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const baseUrl = (process.env.EDITOR_API_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const secret = process.env.JWT_SECRET ?? 'local-development-only-change-before-deploy';
if (secret.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters.');

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function makeAdminToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const payload = encode({ sub: 'editor-api-acceptance', role: 'Admin', iat: now, exp: now + 600 });
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`PASS ${message}`);
}

function shrinkFootprint(geometry) {
  const points = [];
  const visitPoints = (node) => {
    if (Array.isArray(node) && typeof node[0] === 'number' && typeof node[1] === 'number') {
      points.push(node);
      return;
    }
    for (const item of node) visitPoints(item);
  };
  visitPoints(geometry.coordinates);
  const bounds = points.reduce((result, point) => ({
    minX: Math.min(result.minX, point[0]), minY: Math.min(result.minY, point[1]),
    maxX: Math.max(result.maxX, point[0]), maxY: Math.max(result.maxY, point[1]),
  }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;
  const shrink = (node) => {
    if (Array.isArray(node) && typeof node[0] === 'number' && typeof node[1] === 'number') {
      return [centerX + (node[0] - centerX) * 0.25, centerY + (node[1] - centerY) * 0.25, ...node.slice(2)];
    }
    return node.map(shrink);
  };
  return { type: geometry.type, coordinates: shrink(geometry.coordinates) };
}

async function call(path, { token, method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const contentType = response.headers.get('content-type') ?? '';
  const data = contentType.includes('json') ? await response.json() : await response.arrayBuffer();
  return { response, data };
}

const unauthorized = await call('/api/editor/buildings');
assert(unauthorized.response.status === 401, 'editor reads require a signed bearer token');

const token = makeAdminToken();
const initial = await call('/api/editor/buildings', { token });
assert(initial.response.ok, 'authorized editor can load buildings and floor summaries');
assert(initial.data.buildings.length === 8, 'editor lists eight synthetic buildings');
assert(initial.data.buildings.reduce((sum, building) => sum + building.floors.length, 0) === 56, 'editor lists all 56 Excel floor rows');

const buildingA1 = initial.data.buildings.find((building) => building.code === 'A1');
const buildingA2 = initial.data.buildings.find((building) => building.code === 'A2');
assert(buildingA1 && buildingA2, 'seed buildings A1 and A2 are present');

const outsideDraft = await call('/api/editor/change-sets', {
  token,
  method: 'POST',
  body: {
    entity_type: 'building', operation: 'update', entity_id: buildingA1.id,
    payload: { code: buildingA1.code, name: buildingA1.name, footprint: shrinkFootprint(buildingA1.footprint) },
  },
});
assert(outsideDraft.response.ok, 'a smaller footprint edit is saved as a draft');
const outside = await call(`/api/editor/change-sets/${outsideDraft.data.id}/publish`, { token, method: 'POST' });
assert(outside.response.status === 409 && outside.data.code === 'FOOTPRINT_PUBLISH_CONFLICT'
  && outside.data.conflicts?.floors_outside?.length > 0, 'R11 blocks a footprint that no longer contains floors and returns the conflict list');

const collisionDraft = await call('/api/editor/change-sets', {
  token,
  method: 'POST',
  body: {
    entity_type: 'building', operation: 'update', entity_id: buildingA1.id,
    payload: { code: buildingA1.code, name: buildingA1.name, footprint: buildingA2.footprint },
  },
});
assert(collisionDraft.response.ok, 'a valid footprint edit is saved as a draft');
const collision = await call(`/api/editor/change-sets/${collisionDraft.data.id}/publish`, { token, method: 'POST' });
assert(collision.response.status === 409 && collision.data.code === 'FOOTPRINT_PUBLISH_CONFLICT', 'R12 rejects an overlapping building footprint at publish');

const updateDraft = await call('/api/editor/change-sets', {
  token,
  method: 'POST',
  body: { entity_type: 'building', operation: 'update', entity_id: buildingA1.id, payload: { code: buildingA1.code, name: buildingA1.name } },
});
assert(updateDraft.response.ok, 'building changes are persisted through a draft');
const published = await call(`/api/editor/change-sets/${updateDraft.data.id}/publish`, { token, method: 'POST' });
assert(published.response.ok && published.data.status === 'published', 'valid building edits publish as a new dataset version');

const current = await call('/api/editor/buildings', { token });
assert(current.response.ok && current.data.dataset_version === published.data.dataset_version, 'editor reads the newly published dataset');
const updatedA1 = current.data.buildings.find((building) => building.code === 'A1');
const temporaryFloorLevel = 1000 + (Date.now() % 80000);
const duplicateFloor = await call('/api/editor/change-sets', {
  token,
  method: 'POST',
  body: { entity_type: 'floor', operation: 'create', payload: { building_id: updatedA1.id, level: 1, name: 'Duplicate acceptance row' } },
});
assert(duplicateFloor.response.ok, 'floor changes are persisted as drafts before validation');
const duplicateResult = await call(`/api/editor/change-sets/${duplicateFloor.data.id}/publish`, { token, method: 'POST' });
assert(duplicateResult.response.status === 409, 'R13 rejects duplicate floor levels in one building');

const createdFloor = await call('/api/editor/change-sets', {
  token,
  method: 'POST',
  body: { entity_type: 'floor', operation: 'create', payload: { building_id: updatedA1.id, level: temporaryFloorLevel, name: 'Acceptance temporary floor' } },
});
assert(createdFloor.response.ok, 'a new floor can be drafted');
const floorPublish = await call(`/api/editor/change-sets/${createdFloor.data.id}/publish`, { token, method: 'POST' });
assert(floorPublish.response.ok, 'a floor with a unique level can be published');
const afterCreate = await call('/api/editor/buildings', { token });
const testFloor = afterCreate.data.buildings.find((building) => building.id === updatedA1.id).floors.find((floor) => floor.level === temporaryFloorLevel);
assert(testFloor, 'published floor appears in the building panel data');

const impact = await call(`/api/editor/floors/${testFloor.id}/impact`, { token });
assert(impact.response.ok && impact.data.delete_mode === 'archive', 'delete impact identifies versioned floors for soft archive');
const unconfirmedDelete = await call('/api/editor/change-sets', {
  token,
  method: 'POST',
  body: { entity_type: 'floor', operation: 'delete', entity_id: testFloor.id, payload: {} },
});
assert(unconfirmedDelete.response.status === 409 && unconfirmedDelete.data.code === 'DELETE_IMPACT_CONFIRMATION_REQUIRED', 'R14 refuses deletion until the displayed impact is confirmed');
const deleteDraft = await call('/api/editor/change-sets', {
  token,
  method: 'POST',
  body: { entity_type: 'floor', operation: 'delete', entity_id: testFloor.id, confirm_impact: true, payload: {} },
});
assert(deleteDraft.response.ok, 'floor deletion requires and accepts explicit impact confirmation');
const deleted = await call(`/api/editor/change-sets/${deleteDraft.data.id}/publish`, { token, method: 'POST' });
assert(deleted.response.ok, 'confirmed floor deletion publishes');
const afterDelete = await call('/api/editor/buildings', { token });
assert(afterDelete.data.buildings.reduce((sum, building) => sum + building.floors.length, 0) === 56, 'soft-archived floor is removed from the active panel');

const config = await call('/api/map/config');
assert(config.response.ok && config.data.dataset_version === deleted.data.dataset_version, 'map config follows the published dataset version');
const z = 15;
const longitude = 105.74;
const latitude = 20.96;
const scale = 2 ** z;
const x = Math.floor(((longitude + 180) / 360) * scale);
const latitudeRadians = (latitude * Math.PI) / 180;
const y = Math.floor(((1 - Math.asinh(Math.tan(latitudeRadians)) / Math.PI) / 2) * scale);
const tileUrl = config.data.tiles.buildings.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
const tile = await fetch(tileUrl);
const tileBytes = tile.ok ? await tile.arrayBuffer() : new ArrayBuffer(0);
assert(tile.ok && tileBytes.byteLength > 0, 'version-pinned building vector tile is returned through the API');
const historicalTileUrl = config.data.tiles.buildings
  .replace(config.data.dataset_version, initial.data.dataset_version)
  .replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
const historicalTile = await fetch(historicalTileUrl);
const historicalTileBytes = historicalTile.ok ? await historicalTile.arrayBuffer() : new ArrayBuffer(0);
assert(historicalTile.ok && historicalTileBytes.byteLength > 0, 'a retired dataset version remains readable from its pinned tile URL');

const martinUrl = (process.env.MARTIN_INTERNAL_URL ?? 'http://martin:3000').replace(/\/$/, '');
const martinCatalog = await fetch(`${martinUrl}/catalog`).then((response) => response.json());
assert(Object.keys(martinCatalog.tiles ?? {}).sort().join(',') === 'buildings,floors,gates,parking_lots,spaces', 'public Martin catalog exposes only approved facility map layers');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  const audit = await pool.query("SELECT count(*)::integer count FROM facility.audit_log WHERE actor='editor-api-acceptance' AND action IN ('draft.create','dataset.publish')");
  const outbox = await pool.query("SELECT count(*)::integer count FROM facility.outbox_event WHERE event_type='facility.dataset.published'");
  assert(audit.rows[0].count >= 8, 'draft and publish actions are written to the audit log');
  assert(outbox.rows[0].count >= 3, 'published map changes are sent through the outbox');
} finally {
  await pool.end();
}

console.log('E2 editor HTTP, geometry, deletion, audit, outbox, and tile checks passed.');
