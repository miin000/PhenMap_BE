import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const { Pool } = pg;
const SEED_DATASET_ID = '00000000-0000-4000-8000-000000000001';
const LOCAL_DATABASE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'db', 'postgres']);

function requireLocalSeedTarget() {
  if (process.env.SEED_ALLOW_SYNTHETIC !== 'true') {
    throw new Error('Synthetic seed is disabled. Set SEED_ALLOW_SYNTHETIC=true only for a local development database.');
  }
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is required.');
  const host = new URL(raw).hostname.toLowerCase();
  if (!LOCAL_DATABASE_HOSTS.has(host)) {
    throw new Error(`Refusing to write synthetic geometry to non-local database host '${host}'.`);
  }
  return raw;
}

const databaseUrl = requireLocalSeedTarget();
const seedDirectory = path.join(process.cwd(), 'db', 'seed');
const campusData = JSON.parse(await readFile(path.join(seedDirectory, 'sample_campus.geojson'), 'utf8'));
const floorSummary = JSON.parse(await readFile(path.join(seedDirectory, 'floor-summary.json'), 'utf8'));
const pool = new Pool({ connectionString: databaseUrl, max: 2 });

const roomTypes = [
  { code: 'LT', name: 'Phòng học thường (tạm)', color: '#4F8A62', fixedDepth: true, hasCapacity: true, sortOrder: 10 },
  { code: 'HT', name: 'Hội trường / giảng đường dốc', color: '#D19A37', fixedDepth: true, hasCapacity: true, sortOrder: 20 },
  { code: 'CV', name: 'Phòng công vụ', color: '#6B7280', fixedDepth: true, hasCapacity: false, sortOrder: 30 },
  { code: 'PM', name: 'Phòng máy (chưa xác minh)', color: '#5D75B8', fixedDepth: true, hasCapacity: true, sortOrder: 40 },
];

const assetTypes = [
  { code: 'DESK_2', name: 'Bàn học 2 chỗ', category: 'Bàn', width: 1.2, depth: 0.5, shape: 'rect', attributes: {} },
  { code: 'DESK_1', name: 'Bàn đơn', category: 'Bàn', width: 0.6, depth: 0.45, shape: 'rect', attributes: {} },
  { code: 'CHAIR', name: 'Ghế ngồi', category: 'Ghế', width: 0.45, depth: 0.45, shape: 'rect', attributes: {} },
  { code: 'DESK_TEACHER', name: 'Bàn giảng viên', category: 'Bàn', width: 1.2, depth: 0.6, shape: 'rect', attributes: {} },
  { code: 'BOARD', name: 'Bảng viết', category: 'Bảng', width: 3.6, depth: 0.1, shape: 'rect', attributes: { wallMounted: true } },
  { code: 'CABINET', name: 'Tủ', category: 'Tủ', width: 0.9, depth: 0.45, shape: 'rect', attributes: {} },
  { code: 'PC', name: 'Máy tính để bàn', category: 'Thiết bị', width: 0.4, depth: 0.4, shape: 'rect', attributes: { fields: ['configuration', 'serial', 'status'] } },
  { code: 'PROJECTOR', name: 'Máy chiếu', category: 'Thiết bị', width: 0.4, depth: 0.3, shape: 'icon', attributes: { fields: ['model', 'serial'], ceilingMounted: true } },
  { code: 'HALL_SEAT_ROW', name: 'Dãy ghế hội trường', category: 'Ghế hội trường', width: null, depth: null, shape: 'icon', attributes: { quantityField: 'seat_count' } },
  { code: 'AC', name: 'Điều hòa', category: 'Thiết bị', width: 0.9, depth: 0.25, shape: 'icon', attributes: {} },
];

const templates = [
  { code: 'LT_40', name: 'Lớp thường 40 chỗ', roomType: 'LT', capacityKey: 'capacity.single_class', config: { use: 'single_room', seatsPerDesk: 2, notes: 'TODO: xác minh kích thước và lối đi.' }, assets: [['DESK_2', 20, { arrangement: 'rows', seatsPerUnit: 2 }], ['CHAIR', 40, { arrangement: 'pair_with_desk' }], ['DESK_TEACHER', 1, {}], ['BOARD', 1, { wallMounted: true }], ['PROJECTOR', 1, { ceilingMounted: true }] ] },
  { code: 'LT_80', name: 'Lớp thường 80 chỗ (2 phòng liền)', roomType: 'LT', capacityKey: 'capacity.pair_class', config: { use: 'two_adjacent_rooms', seatsPerRoom: 40, notes: 'TODO: xác minh nhóm phòng và kích thước.' }, assets: [['DESK_2', 40, { distribution: 'per_room', perRoomQuantity: 20 }], ['CHAIR', 80, { distribution: 'per_room', perRoomQuantity: 40 }], ['DESK_TEACHER', 2, {}], ['BOARD', 2, { wallMounted: true }], ['PROJECTOR', 2, { ceilingMounted: true }] ] },
  { code: 'PM_40', name: 'Phòng máy 40 chỗ (tạm)', roomType: 'PM', capacityKey: 'capacity.single_class', config: { use: 'single_room', notes: 'Chưa có phòng máy được xác nhận; TODO: xác minh bố trí.' }, assets: [['DESK_1', 40, { arrangement: 'rows' }], ['CHAIR', 40, { arrangement: 'pair_with_desk' }], ['PC', 40, { placement: 'on_desk' }] ] },
  { code: 'PM_80', name: 'Phòng máy 80 chỗ (2 phòng liền)', roomType: 'PM', capacityKey: 'capacity.pair_class', config: { use: 'two_adjacent_rooms', seatsPerRoom: 40, notes: 'Chưa có phòng máy được xác nhận; TODO: xác minh bố trí.' }, assets: [['DESK_1', 80, { distribution: 'per_room', perRoomQuantity: 40 }], ['CHAIR', 80, { distribution: 'per_room', perRoomQuantity: 40 }], ['PC', 80, { distribution: 'per_room', perRoomQuantity: 40, placement: 'on_desk' }] ] },
  { code: 'GD_DOC', name: 'Giảng đường dốc', roomType: 'HT', capacityKey: null, config: { tier_count: null, notes: 'TODO: xác minh số bậc và sức chứa.' }, assets: [['HALL_SEAT_ROW', 1, { rows: null, seat_count: null }] ] },
  { code: 'HT', name: 'Hội trường', roomType: 'HT', capacityKey: null, config: { notes: 'TODO: xác minh số ghế theo cụm.' }, assets: [['HALL_SEAT_ROW', 1, { rows: null, seat_count: null }] ] },
  { code: 'CV', name: 'Phòng công vụ (tối giản)', roomType: 'CV', capacityKey: null, config: { notes: 'Không tính sức chứa phòng học.' }, assets: [['DESK_1', 1, {}], ['CHAIR', 1, {}], ['CABINET', 1, {}] ] },
];

async function upsertRoomTypes(client) {
  const ids = new Map();
  for (const item of roomTypes) {
    const result = await client.query(`
      INSERT INTO facility.room_type (code, name, color, fixed_depth, width_resizable, has_capacity, sort_order)
      VALUES ($1, $2, $3, $4, false, $5, $6)
      ON CONFLICT (code) DO UPDATE SET
        name = EXCLUDED.name, color = EXCLUDED.color, fixed_depth = EXCLUDED.fixed_depth,
        width_resizable = EXCLUDED.width_resizable, has_capacity = EXCLUDED.has_capacity,
        sort_order = EXCLUDED.sort_order
      RETURNING id`, [item.code, item.name, item.color, item.fixedDepth, item.hasCapacity, item.sortOrder]);
    ids.set(item.code, result.rows[0].id);
  }
  return ids;
}

async function upsertAssetTypes(client) {
  const ids = new Map();
  for (const item of assetTypes) {
    const result = await client.query(`
      INSERT INTO facility.asset_type (
        code, name, category, default_width_m, default_depth_m, shape, icon_key,
        resizable, rotatable, countable, attributes_schema
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,false,true,true,$8::jsonb)
      ON CONFLICT (code) DO UPDATE SET
        name=EXCLUDED.name, category=EXCLUDED.category, default_width_m=EXCLUDED.default_width_m,
        default_depth_m=EXCLUDED.default_depth_m, shape=EXCLUDED.shape, icon_key=EXCLUDED.icon_key,
        attributes_schema=EXCLUDED.attributes_schema
      RETURNING id`, [item.code, item.name, item.category, item.width, item.depth, item.shape,
        item.code.toLowerCase(), JSON.stringify(item.attributes)]);
    ids.set(item.code, result.rows[0].id);
  }
  return ids;
}

async function upsertTemplates(client, roomTypeIds, assetTypeIds) {
  const templateIds = new Map();
  for (const template of templates) {
    const result = await client.query(`
      INSERT INTO facility.room_template (code, name, room_type_id, capacity_param_key, config, is_active)
      VALUES ($1,$2,$3,$4,$5::jsonb,true)
      ON CONFLICT (code) DO UPDATE SET
        name=EXCLUDED.name, room_type_id=EXCLUDED.room_type_id,
        capacity_param_key=EXCLUDED.capacity_param_key, config=EXCLUDED.config, is_active=true
      RETURNING id`, [template.code, template.name, roomTypeIds.get(template.roomType), template.capacityKey,
        JSON.stringify(template.config)]);
    const templateId = result.rows[0].id;
    templateIds.set(template.code, templateId);
    for (const [assetCode, quantity, pattern] of template.assets) {
      await client.query(`
        INSERT INTO facility.template_asset (template_id, asset_type_id, quantity, pattern)
        VALUES ($1,$2,$3,$4::jsonb)
        ON CONFLICT (template_id, asset_type_id) DO UPDATE SET quantity=EXCLUDED.quantity, pattern=EXCLUDED.pattern`,
      [templateId, assetTypeIds.get(assetCode), quantity, JSON.stringify(pattern)]);
    }
  }
  for (const [roomType, templateCode] of [['LT', 'LT_40'], ['HT', 'HT'], ['CV', 'CV'], ['PM', 'PM_40']]) {
    await client.query('UPDATE facility.room_type SET default_template_id=$2 WHERE code=$1', [roomType, templateIds.get(templateCode)]);
  }
}

async function upsertParameters(client) {
  const values = [
    ['capacity.single_class', 40, 'Sức chứa lớp thường phòng lẻ, theo Excel nguồn.'],
    ['capacity.pair_class', 80, 'Sức chứa lớp thường nhóm hai phòng liền, theo Excel nguồn.'],
    ['layout.room_depth_m', null, 'TODO: xác minh theo từng tòa; chưa có kích thước thật.'],
    ['layout.move_axis', 'both', 'Mặc định tạm cho đến khi quản trị viên xác minh.'],
    ['layout.grid_m', 0.5, 'Lưới khởi tạo theo đặc tả.'],
    ['layout.snap_threshold_px', 8, 'Ngưỡng khởi tạo; có thể chỉnh trong cấu hình.'],
    ['layout.min_room_gap_m', 0, 'Mặc định theo đặc tả.'],
    ['layout.allow_shared_wall', true, 'Mặc định theo đặc tả.'],
    ['layout.allow_overlap', false, 'Mặc định theo đặc tả.'],
    ['layout.asset_overlap_matrix', { CHAIR: { DESK_1: true, DESK_2: true }, PC: { DESK_1: true } }, 'TODO: xác minh ma trận va chạm theo từng cặp loại.'],
    ['assets.size_status', 'TODO: xác minh theo thực tế', 'Kích thước asset seed là giá trị tạm trong brief.'],
  ];
  for (const [key, value, description] of values) {
    await client.query(`
      INSERT INTO facility.app_parameter (key, value, description)
      VALUES ($1, $2::jsonb, $3)
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, description=EXCLUDED.description, updated_at=now()`,
    [key, JSON.stringify(value), description]);
  }
}

async function seedSpatialFeatures(client, datasetId) {
  const campusFeature = campusData.features.find((feature) => feature.properties.kind === 'campus');
  if (!campusFeature) throw new Error('sample_campus.geojson must include one campus feature.');
  const campusResult = await client.query(`
    INSERT INTO facility.campus (source_code, source_fid)
    VALUES ('synthetic-seed', $1)
    ON CONFLICT (source_code, source_fid) DO UPDATE SET source_fid=EXCLUDED.source_fid
    RETURNING id`, [campusFeature.id]);
  const campusId = campusResult.rows[0].id;
  await client.query(`
    INSERT INTO facility.campus_version (campus_id, dataset_version_id, name, boundary, source_attributes, is_synthetic)
    VALUES ($1,$2,$3,ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($4),4326)),$5::jsonb,true)
    ON CONFLICT (campus_id, dataset_version_id) DO UPDATE SET
      name=EXCLUDED.name, boundary=EXCLUDED.boundary, source_attributes=EXCLUDED.source_attributes`,
  [campusId, datasetId, campusFeature.properties.name, JSON.stringify(campusFeature.geometry), JSON.stringify(campusFeature.properties)]);

  const buildingVersions = new Map();
  for (const feature of campusData.features.filter((item) => item.properties.kind === 'building')) {
    // The editor seed uses a synthetic 40 x 30 m floor boundary. Give the
    // placeholder footprint a little margin around it so the server-side R11
    // containment check is meaningful from the first local run. This is not a
    // surveyed building size; the whole seed must still be replaced by QGIS.
    const footprintResult = await client.query(`
      WITH anchor AS (
        SELECT ST_Centroid(ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1),4326),32648)) AS point
      )
      SELECT ST_AsGeoJSON(ST_Multi(ST_Transform(ST_MakeEnvelope(
        ST_X(point)-21,ST_Y(point)-16,ST_X(point)+21,ST_Y(point)+16,32648
      ),4326))) AS footprint FROM anchor`, [JSON.stringify(feature.geometry)]);
    const footprint = JSON.parse(footprintResult.rows[0].footprint);
    const buildingResult = await client.query(`
      INSERT INTO facility.building (
        campus_id, uid, source_code, source_fid, code, name, anchor_lng, anchor_lat, rotation_deg, status
      )
      SELECT $1,$2,'synthetic-seed',$2,$2,$3,
        ST_X(ST_PointOnSurface(ST_SetSRID(ST_GeomFromGeoJSON($4),4326))),
        ST_Y(ST_PointOnSurface(ST_SetSRID(ST_GeomFromGeoJSON($4),4326))),0,'active'
      ON CONFLICT (uid) DO UPDATE SET
        code=EXCLUDED.code, name=EXCLUDED.name, anchor_lng=EXCLUDED.anchor_lng,
        anchor_lat=EXCLUDED.anchor_lat, rotation_deg=0, status='active'
      RETURNING id`, [campusId, feature.properties.code, feature.properties.name, JSON.stringify(feature.geometry)]);
    const buildingId = buildingResult.rows[0].id;
    const versionResult = await client.query(`
      INSERT INTO facility.building_version (
        building_id, dataset_version_id, name, code, building_type, status, footprint,
        num_floors, floor_count, floor_height_m, height_m, extrusion_eligible,
        quality_flags, source_attributes, is_synthetic, is_footprint_only
      ) VALUES (
        $1,$2,$3,$4,'academic','active',ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($5),4326)),
        $6,$6,3.6,NULL,false,ARRAY['synthetic_geometry','height_review_required'],$7::jsonb,true,false
      )
      ON CONFLICT (building_id, dataset_version_id) DO UPDATE SET
        name=EXCLUDED.name, code=EXCLUDED.code, footprint=EXCLUDED.footprint,
        num_floors=EXCLUDED.num_floors, floor_count=EXCLUDED.floor_count,
        floor_height_m=EXCLUDED.floor_height_m, height_m=NULL, status='active',
        quality_flags=EXCLUDED.quality_flags, source_attributes=EXCLUDED.source_attributes,
        is_synthetic=true, is_footprint_only=false
      RETURNING id`, [buildingId, datasetId, feature.properties.name, feature.properties.code,
        JSON.stringify(footprint), feature.properties.floor_count, JSON.stringify(feature.properties)]);
    buildingVersions.set(feature.properties.code, { id: buildingId, versionId: versionResult.rows[0].id, geometry: footprint });
    await client.query(`
      INSERT INTO facility.building_layout_config (
        building_id, room_depth_m, move_axis, grid_m, snap_threshold_px,
        min_room_gap_m, allow_shared_wall, allow_overlap
      ) VALUES ($1,NULL,'both',0.5,8,0,true,false)
      ON CONFLICT (building_id) DO UPDATE SET
        room_depth_m=NULL, move_axis='both', grid_m=0.5, snap_threshold_px=8,
        min_room_gap_m=0, allow_shared_wall=true, allow_overlap=false, updated_at=now()`, [buildingId]);
  }

  for (const floor of floorSummary.floors) {
    const building = buildingVersions.get(floor.building);
    if (!building) throw new Error(`No synthetic geometry for ${floor.building}.`);
    const floorName = `Tầng ${floor.level}`;
    const floorResult = await client.query(`
      INSERT INTO facility.floor (building_id, floor_number, level, name, sort_order, elevation_m, status)
      VALUES ($1,$2,$2,$3,$2,0,'active')
      ON CONFLICT (building_id, level) WHERE status='active' DO UPDATE SET
        floor_number=EXCLUDED.floor_number, name=EXCLUDED.name,
        sort_order=EXCLUDED.sort_order, elevation_m=0, status='active'
      RETURNING id`, [building.id, floor.level, floorName]);
    const floorId = floorResult.rows[0].id;
    const sourceAttributes = {
      source_file: floorSummary.source_file,
      source_sheet: floorSummary.source_sheet,
      source_room_count: floor.room_count,
      source_room_types: { LT: floor.lt, HT: floor.ht, CV: floor.cv },
      source_adjacent_groups: floor.adjacent_groups,
      source_capacity: floor.capacity,
      source_confirmed: false,
      is_synthetic: true,
    };
    await client.query(`
      INSERT INTO facility.floor_version (
        floor_id, building_version_id, dataset_version_id, elevation_m, geom,
        source_attributes, is_synthetic, base_height_m, top_height_m, footprint_building_id,
        floor_number, status
      ) VALUES (
        $1,$2,$3,0,ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($4),4326)),
        $5::jsonb,true,NULL,NULL,$6,$7,'active'
      )
      ON CONFLICT (floor_id, dataset_version_id) DO UPDATE SET
        building_version_id=EXCLUDED.building_version_id, elevation_m=0,
        geom=EXCLUDED.geom, source_attributes=EXCLUDED.source_attributes,
        is_synthetic=true, base_height_m=NULL, top_height_m=NULL,
        footprint_building_id=EXCLUDED.footprint_building_id,
        floor_number=EXCLUDED.floor_number,status='active'`,
    [floorId, building.versionId, datasetId, JSON.stringify(building.geometry), JSON.stringify(sourceAttributes), building.id, floor.level]);

    const localBoundary = 'SRID=0;POLYGON((0 0,40 0,40 30,0 30,0 0))';
    const updatedGeometry = await client.query(`
      UPDATE facility.floor_geometry
      SET boundary=ST_GeomFromEWKT($2), is_synthetic=true
      WHERE floor_id=$1 AND valid_to IS NULL`, [floorId, localBoundary]);
    if (updatedGeometry.rowCount === 0) {
      await client.query(`
        INSERT INTO facility.floor_geometry (floor_id, boundary, is_synthetic)
        VALUES ($1,ST_GeomFromEWKT($2),true)`, [floorId, localBoundary]);
    }
  }

  for (const feature of campusData.features.filter((item) => item.properties.kind === 'parking_lot')) {
    const result = await client.query(`
      INSERT INTO facility.parking_lot (campus_id, uid, source_code, source_fid)
      VALUES ($1,$2,'synthetic-seed',$2)
      ON CONFLICT (uid) DO UPDATE SET source_fid=EXCLUDED.source_fid
      RETURNING id`, [campusId, feature.id]);
    await client.query(`
      INSERT INTO facility.parking_lot_version (
        parking_lot_id, dataset_version_id, name, capacity, vehicle_type, geom, source_attributes, is_synthetic
      ) VALUES ($1,$2,$3,$4,$5,ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($6),4326)),$7::jsonb,true)
      ON CONFLICT (parking_lot_id, dataset_version_id) DO UPDATE SET
        name=EXCLUDED.name, capacity=EXCLUDED.capacity, vehicle_type=EXCLUDED.vehicle_type,
        geom=EXCLUDED.geom, source_attributes=EXCLUDED.source_attributes, is_synthetic=true`,
    [result.rows[0].id, datasetId, feature.properties.name, feature.properties.capacity,
      feature.properties.vehicle_type, JSON.stringify(feature.geometry), JSON.stringify(feature.properties)]);
  }

  for (const feature of campusData.features.filter((item) => item.properties.kind === 'gate')) {
    const result = await client.query(`
      INSERT INTO facility.gate (campus_id, uid, source_code, source_fid)
      VALUES ($1,$2,'synthetic-seed',$2)
      ON CONFLICT (uid) DO UPDATE SET source_fid=EXCLUDED.source_fid
      RETURNING id`, [campusId, feature.id]);
    await client.query(`
      INSERT INTO facility.gate_version (gate_id, dataset_version_id, name, card_required, geom, source_attributes, is_synthetic)
      VALUES ($1,$2,$3,$4,ST_SetSRID(ST_GeomFromGeoJSON($5),4326),$6::jsonb,true)
      ON CONFLICT (gate_id, dataset_version_id) DO UPDATE SET
        name=EXCLUDED.name, card_required=EXCLUDED.card_required, geom=EXCLUDED.geom,
        source_attributes=EXCLUDED.source_attributes, is_synthetic=true`,
    [result.rows[0].id, datasetId, feature.properties.name, feature.properties.card_required,
      JSON.stringify(feature.geometry), JSON.stringify(feature.properties)]);
  }
}

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const published = await client.query(`
      SELECT id FROM facility.dataset_version WHERE status='published' AND id<>$1 FOR UPDATE
    `, [SEED_DATASET_ID]);
    if (published.rowCount > 0) {
      const seededBaseline = await client.query('SELECT 1 FROM facility.dataset_version WHERE id=$1', [SEED_DATASET_ID]);
      if (seededBaseline.rowCount > 0) {
        await client.query('COMMIT');
        console.log('Synthetic baseline already exists; later published datasets are preserved, so seed was skipped.');
        return;
      }
      throw new Error('Refusing to add synthetic seed data beside a published dataset. Use a clean local database.');
    }
    await client.query(`
      INSERT INTO facility.dataset_version (id, version, source_name, source_checksum, status, published_at)
      VALUES ($1,'synthetic-seed-v1','synthetic-webgis-editor','synthetic-webgis-editor-seed-v1','published',now())
      ON CONFLICT (id) DO UPDATE SET version=EXCLUDED.version, status='published',
        published_at=COALESCE(facility.dataset_version.published_at,now())`,
    [SEED_DATASET_ID]);
    const roomTypeIds = await upsertRoomTypes(client);
    const assetTypeIds = await upsertAssetTypes(client);
    await upsertTemplates(client, roomTypeIds, assetTypeIds);
    await upsertParameters(client);
    await seedSpatialFeatures(client, SEED_DATASET_ID);
    await client.query('COMMIT');
    console.log(`Seeded the synthetic campus, ${floorSummary.floors.length} Excel floor rows, room/asset catalogs, templates and parameters.`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

await run();
