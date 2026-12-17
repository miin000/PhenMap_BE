import pg from 'pg';

const { Client } = pg;
const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', 'db', 'postgres']);
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !allowedHosts.has(new URL(databaseUrl).hostname.toLowerCase())) {
  throw new Error('This verification script only runs against a local Compose database.');
}

const client = new Client({ connectionString: databaseUrl });
await client.connect();
try {
  const extension = await client.query("SELECT 1 FROM pg_extension WHERE extname='postgis'");
  assert(extension.rowCount === 1, 'PostGIS extension is installed.');
  const buildings = await client.query(`
    SELECT count(*)::integer count FROM facility.building b
    JOIN facility.building_version v ON v.building_id=b.id
    JOIN facility.dataset_version d ON d.id=v.dataset_version_id AND d.status='published'
    WHERE b.status='active' AND v.is_synthetic`);
  assert(buildings.rows[0]?.count === 8, 'Eight synthetic buildings are published.');
  const floors = await client.query(`
    SELECT count(*)::integer count,
      count(*) FILTER (WHERE b.code='A8' AND f.level=1)::integer AS a8_level_1,
      count(*) FILTER (WHERE b.code='A8' AND f.level=1 AND (fv.source_attributes->>'source_room_count')::integer=0)::integer AS empty_a8_level_1
    FROM facility.floor f
    JOIN facility.building b ON b.id=f.building_id
    JOIN facility.floor_version fv ON fv.floor_id=f.id AND fv.valid_to IS NULL
    WHERE f.status='active' AND fv.is_synthetic`);
  assert(floors.rows[0]?.count === 56, 'All 56 floor rows from the Excel summary are seeded.');
  assert(floors.rows[0]?.a8_level_1 === 1 && floors.rows[0]?.empty_a8_level_1 === 1, 'A8 level 1 is present and has zero rooms.');
  const catalogs = await client.query(`
    SELECT
      (SELECT count(*)::integer FROM facility.room_type) room_types,
      (SELECT count(*)::integer FROM facility.asset_type) asset_types,
      (SELECT count(*)::integer FROM facility.room_template) room_templates,
      (SELECT count(*)::integer FROM facility.app_parameter) app_parameters,
      (SELECT count(*)::integer FROM facility.room) rooms`);
  assert(catalogs.rows[0]?.room_types === 4, 'Four room types are seeded.');
  assert(catalogs.rows[0]?.asset_types === 10, 'Ten asset types are seeded.');
  assert(catalogs.rows[0]?.room_templates === 7, 'Seven room templates are seeded.');
  assert(catalogs.rows[0]?.app_parameters >= 10, 'Layout and capacity parameters are seeded.');
  assert(catalogs.rows[0]?.rooms === 0, 'No unverified room records are invented by E1.');

  await client.query('BEGIN');
  const probeId = '00000000-0000-4000-8000-000000000099';
  await client.query(`
    INSERT INTO facility.dataset_version (id,version,source_name,source_checksum,status)
    VALUES ($1,'e1-overlap-probe','e1-acceptance','e1-overlap-probe','loading')`, [probeId]);
  let overlapRejected = false;
  try {
    await client.query(`
      INSERT INTO facility.building_version (
        building_id,dataset_version_id,name,code,footprint,num_floors,floor_count,valid_from
      )
      SELECT building_id,$1,name,code,footprint,num_floors,floor_count,now()
      FROM facility.building_version WHERE valid_to IS NULL LIMIT 1`, [probeId]);
  } catch (error) {
    overlapRejected = error?.code === '23P01';
  } finally {
    await client.query('ROLLBACK');
  }
  assert(overlapRejected, 'Overlapping building validity intervals are rejected by GiST exclusion.');
  console.log('E1 local seed and temporal constraint checks passed.');
  console.log(JSON.stringify({ buildings: buildings.rows[0].count, floors: floors.rows[0].count, ...catalogs.rows[0] }));
} finally {
  await client.end();
}

function assert(condition, message) {
  if (!condition) throw new Error(`E1 verification failed: ${message}`);
  console.log(`PASS ${message}`);
}
