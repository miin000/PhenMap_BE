import { createHmac } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const baseUrl = (process.env.EDITOR_API_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const secret = process.env.JWT_SECRET ?? 'local-development-only-change-before-deploy';
if (secret.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters.');

function assert(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`PASS ${message}`);
}

function makeAdminToken() {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const now = Math.floor(Date.now() / 1000);
  const payload = encode({ sub: 'room-management-acceptance', role: 'Admin', iat: now, exp: now + 600 });
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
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
  const data = contentType.includes('json') ? await response.json() : null;
  return { response, data };
}

async function requireOk(path, options) {
  const result = await call(path, options);
  if (!result.response.ok) {
    throw new Error(`${options?.method ?? 'GET'} ${path} failed with HTTP ${result.response.status}: ${JSON.stringify(result.data)}`);
  }
  return result.data;
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let groupedFloorId;
try {
  const counts = await pool.query(`SELECT count(*) FILTER (WHERE r.status <> 'archived')::integer AS rooms,
      count(*) FILTER (WHERE r.status <> 'archived' AND rt.code = 'LT')::integer AS lt,
      count(*) FILTER (WHERE r.status <> 'archived' AND rt.code = 'HT')::integer AS ht,
      count(*) FILTER (WHERE r.status <> 'archived' AND rt.code = 'CV')::integer AS cv
    FROM facility.room r JOIN facility.room_type rt ON rt.id = r.room_type_id`);
  const groups = await pool.query('SELECT count(*)::integer AS count FROM facility.room_group');
  const actual = { ...counts.rows[0], groups: groups.rows[0].count };
  assert(actual.rooms === 296 && actual.lt === 178 && actual.ht === 7 && actual.cv === 111 && actual.groups === 47,
    `E3 workbook counts remain exact: ${JSON.stringify(actual)}`);
  const groupedFloor = await pool.query('SELECT floor_id FROM facility.room_group ORDER BY floor_id LIMIT 1');
  groupedFloorId = groupedFloor.rows[0]?.floor_id;
} finally {
  await pool.end();
}

if (!groupedFloorId) throw new Error('No room group is available for the adjacency acceptance check.');

const token = makeAdminToken();
const [layout, catalog] = await Promise.all([
  requireOk(`/api/editor/floors/${groupedFloorId}/layout`, { token }),
  requireOk('/api/editor/room-types', { token }),
]);
assert(catalog.room_types.length > 0, 'room-type catalog is readable');
assert(layout.rooms.length > 0 && layout.groups.length > 0, 'floor endpoint lists rooms and adjacency groups');

const roomDetails = await requireOk(`/api/v1/rooms/${layout.rooms[0].room_id}`, { token });
assert(roomDetails.id === layout.rooms[0].room_id && roomDetails.attributes && Array.isArray(roomDetails.groups),
  'Room panel endpoint returns room attributes and groups');

const code = `E5_${Date.now().toString(36)}`.toUpperCase();
let roomTypeId;
let draftId;
try {
  const createdType = await requireOk('/api/editor/room-types', {
    token,
    method: 'POST',
    body: {
      code, name: 'Room management acceptance', color: '#527A61', fixed_depth: false,
      width_resizable: true, min_width_m: 2, max_width_m: 6, has_capacity: true, sort_order: 10000,
    },
  });
  roomTypeId = createdType.id;
  assert(roomTypeId && createdType.code === code, 'room type can be created');

  const updatedType = await requireOk(`/api/editor/room-types/${roomTypeId}`, {
    token,
    method: 'PATCH',
    body: { ...createdType, width_resizable: false, min_width_m: null, max_width_m: null },
  });
  assert(updatedType.width_resizable === false, 'room type rules can be updated');

  const nextLayout = await requireOk(`/api/editor/floors/${groupedFloorId}/layout`, { token });
  const nextRule = nextLayout.room_types.find((item) => item.code === code);
  assert(nextRule && nextRule.width_resizable === false, 'updated type rules are immediately available to the Floor Editor');

  const rooms = layout.rooms.map((room) => ({ ...room, attributes: { ...(room.attributes ?? {}) } }));
  rooms[0].attributes.room_management_acceptance = true;
  const editedGroup = layout.groups[0];
  const nextKind = editedGroup.kind === 'adjacent' ? 'connected' : 'adjacent';
  const groups = layout.groups.map((group) => ({
    id: group.id,
    kind: group.id === editedGroup.id ? nextKind : group.kind,
    source_notation: group.source_notation,
    members: group.members.map((member) => member.room_id),
  }));
  const draft = await requireOk(`/api/editor/floors/${groupedFloorId}/change-sets`, {
    token,
    method: 'POST',
    body: { expected_version: layout.layout_version, rooms, groups },
  });
  draftId = draft.id;
  const saved = await requireOk(`/api/editor/floor-layout/change-sets/${draftId}/layout`, { token });
  assert(saved.rooms[0].attributes.room_management_acceptance === true && saved.groups[0].kind === nextKind,
    'room attributes and adjacency edits persist in the draft snapshot');
  const validation = await requireOk(`/api/editor/floor-layout/change-sets/${draftId}/validate`, {
    token, method: 'POST', body: {},
  });
  assert(validation.valid, 'server revalidates the room and adjacency draft');
} finally {
  if (draftId) await requireOk(`/api/editor/floor-layout/change-sets/${draftId}`, { token, method: 'DELETE' });
  if (roomTypeId) await requireOk(`/api/editor/room-types/${roomTypeId}`, { token, method: 'DELETE' });
}

console.log('E5 room management acceptance passed.');
