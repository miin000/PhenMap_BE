import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const apiBase = (process.env.ROOM_IMPORT_API_URL ?? 'http://127.0.0.1:3001/api').replace(/\/+$/, '');
const token = process.env.EDITOR_TOKEN;
if (!token) throw new Error('Set EDITOR_TOKEN to an Admin or Facility Manager token.');
const workbookPath = path.resolve(process.cwd(), process.env.ROOM_WORKBOOK_PATH ?? '../docs/Kiem_dem_phong_Phenikaa.xlsx');
const workbook = await readFile(workbookPath);
const form = new FormData();
form.set('file', new Blob([workbook]), path.basename(workbookPath));

async function request(url, init = {}) {
  const response = await fetch(`${apiBase}${url}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init.headers },
  });
  const body = await response.json().catch(() => ({}));
  assert.equal(response.ok, true, `${response.status}: ${JSON.stringify(body)}`);
  return body;
}

const staged = await request('/import/rooms', { method: 'POST', body: form });
assert.deepEqual(staged.counts, { rooms: 296, LT: 178, HT: 7, CV: 111, groups: 47, reviews: 52 });
const duplicate = await request('/import/rooms', { method: 'POST', body: form });
assert.equal(duplicate.batch_id, staged.batch_id, 'Uploading the same workbook should be idempotent.');
assert.equal(duplicate.duplicate_upload, true);

const before = await request(`/import/rooms/${staged.batch_id}`);
assert.equal(before.row_count, 395);
assert.equal(before.pending_count, 395);
const confirmed = await request(`/import/rooms/${staged.batch_id}/confirm`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ confirm_all: true }),
});
assert.equal(confirmed.batch_status, 'confirmed');
assert.equal(confirmed.rooms, 296);
assert.deepEqual(confirmed.room_types, { lt: 178, ht: 7, cv: 111 });
assert.equal(confirmed.groups, 47);
assert.equal(confirmed.pending_rows, 0);

const after = await request(`/import/rooms/${staged.batch_id}`);
assert.equal(after.status, 'confirmed');
assert.equal(after.confirmed_count, 395);
assert.equal(after.pending_count, 0);
console.log(JSON.stringify({
  batch_id: staged.batch_id,
  rooms: confirmed.rooms,
  room_types: confirmed.room_types,
  groups: confirmed.groups,
  adjacency_edges: confirmed.adjacency,
  staging_rows_confirmed: after.confirmed_count,
  result: 'E3 room import acceptance passed',
}, null, 2));
