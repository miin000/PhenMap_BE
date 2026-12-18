import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseAndValidateBuildingFloors } from './building_floors_csv.mjs';
import { ImportPlanError, isPublishedChecksumNoOp, prepareImport, prepareImportLayers, stableUuid, validateFloorSourceSelection, validateImportTarget } from './import_map_data.mjs';
import { parseAndValidateBuildingFloorsGeoJson } from './building_floors_csv.mjs';

const fixturePath = fileURLToPath(new URL('../test/fixtures/facility-import.fixture.geojson', import.meta.url));
const floorsFixturePath = fileURLToPath(new URL('../test/fixtures/building_floors.fixture.csv', import.meta.url));
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
const floorsFixture = await readFile(floorsFixturePath);

function layersFromFixture() {
  const layers: Record<string, { type: 'FeatureCollection'; features: unknown[] }> = {};
  for (const feature of fixture.features) {
    const layer = feature.properties._layer;
    (layers[layer] ??= { type: 'FeatureCollection', features: [] }).features.push(feature);
  }
  return layers;
}

const buildingFeatures = fixture.features.filter((feature: { properties: { _layer: string } }) => feature.properties._layer === 'buildings');

describe('import target guards', () => {
  const valid = {
    branch: 'dev', targetBranch: 'dev',
    connectionString: 'postgres://user:password@ep-dev-test.example.neon.tech/db?sslmode=require',
    expectedEndpoint: 'ep-dev-test', branchId: 'br-dev-test',
  };

  it('requires matching development branch and expected direct endpoint', () => {
    const connection = validateImportTarget(valid);
    expect(new URL(connection).searchParams.get('uselibpqcompat')).toBe('true');
    expect(() => validateImportTarget({ ...valid, expectedEndpoint: undefined }))
      .toThrow(/MIGRATION_EXPECTED_ENDPOINT must be set/);
    expect(() => validateImportTarget({ ...valid, branch: 'production', targetBranch: 'production' }))
      .toThrow(/matching non-production/);
    expect(() => validateImportTarget({ ...valid, connectionString: valid.connectionString.replace('ep-dev-test.', 'ep-dev-test-pooler.') }))
      .toThrow(/without -pooler/);
    expect(() => validateImportTarget({ ...valid, expectedEndpoint: 'ep-other' }))
      .toThrow(/does not match/);
  });
});

describe('building_floors.csv validation', () => {
  it('accepts UTF-8 BOM and maps comma-separated decimal heights', () => {
    const csv = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), floorsFixture]);
    const result = parseAndValidateBuildingFloors(csv, buildingFeatures);

    expect(result.issues).toEqual([]);
    expect(result.totalFloorCount).toBe(5);
    expect(result.floorsByBuilding.find((building) => building.code === 'A9')).toMatchObject({ floor_count: 2, floor_nos: [1, 2] });
  });

  it('reports legacy floor-count and height differences as warnings only', () => {
    const result = parseAndValidateBuildingFloors(floorsFixture, buildingFeatures);

    expect(result.issues).toEqual([]);
    expect(result.heightWarnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'floor_count_differs_from_legacy_num_floors', building_uid: 'fixture-building-a9' }),
      expect.objectContaining({ kind: 'max_top_height_differs_from_legacy_height', building_uid: 'fixture-building-a9' }),
    ]));
  });

  it('reports duplicate fid/floor, gaps, invalid decimal, and height discontinuity', () => {
    const csv = [
      'fid,building_uid,floor_no,base_height,top_height,footprint_uid',
      'f1,fixture-building-a9,1,1,3,',
      'f1,fixture-building-a9,1,"3,5",3,',
      'f3,fixture-building-a9,3,5,4,',
    ].join('\n');
    const result = parseAndValidateBuildingFloors(csv, buildingFeatures);

    expect(result.issues.join('\n')).toMatch(/duplicate fid/);
    expect(result.issues.join('\n')).toMatch(/duplicate floor_no/);
    expect(result.issues.join('\n')).toMatch(/must be a finite decimal/);
    expect(result.issues.join('\n')).toMatch(/floor 1 must start/);
    expect(result.issues.join('\n')).toMatch(/sequence must be 1\.\.N/);
    expect(result.issues.join('\n')).toMatch(/top_height must be greater/);
  });

  it('rejects wrong headers and invalid UTF-8', () => {
    expect(() => parseAndValidateBuildingFloors('fid;building_uid;floor_no;base_height;top_height', buildingFeatures))
      .toThrow(/header must be/);
    expect(() => parseAndValidateBuildingFloors(Buffer.from([0xff, 0xfe]), buildingFeatures))
      .toThrow(/valid UTF-8/);
  });

  it('checks referenced building UIDs and marks referenced no-floor footprints', () => {
    const csv = [
      'fid,building_uid,floor_no,base_height,top_height,footprint_uid',
      'a9-1,fixture-building-a9,1,0,3,',
      'a9-2,fixture-building-a9,2,3,6,fixture-building-d5',
      'a10-1,fixture-building-a10,1,0,4,missing-footprint',
      'd6-1,missing-owner,1,0,3,',
    ].join('\n');
    const result = parseAndValidateBuildingFloors(csv, buildingFeatures);

    expect(result.issues.join('\n')).toMatch(/building_uid 'missing-owner' does not exist/);
    expect(result.issues.join('\n')).toMatch(/footprint_uid 'missing-footprint' does not exist/);
    expect(result.footprintOnlyUids).toContain('fixture-building-d5');
    expect(result.buildingsWithoutFloors).toEqual(expect.arrayContaining([
      expect.objectContaining({ uid: 'fixture-building-d5' }),
      expect.objectContaining({ uid: 'fixture-building-d6-old' }),
    ]));
  });
});

describe('building_floors.geojson validation', () => {
  const buildings = [
    { id: 'bld-a', properties: { uid: 'bld-a', code: 'A9', num_floors: 1, height: 3 } },
    { id: 'bld-base', properties: { uid: 'bld-base', code: 'B4' } },
    { id: 'bld-empty', properties: { uid: 'bld-empty', code: 'C1' } },
  ];

  it('adapts GeoJSON properties through the shared validator and ignores feature geometry', () => {
    const source = Buffer.from(JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: null, properties: { fid: 'a1', building_uid: 'bld-a', floor_no: 1, base_height: 0, top_height: 3 } },
        { type: 'Feature', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { fid: 'a2', building_uid: 'bld-a', floor_no: 2, base_height: 3, top_height: 6, footprint_uid: 'bld-base' } },
      ],
    }));
    const report = parseAndValidateBuildingFloorsGeoJson(source, buildings);
    expect(report.issues).toEqual([]);
    expect(report.totalFloorCount).toBe(2);
    expect(report.footprintRows).toHaveLength(1);
    expect(report.footprintOnlyUids).toEqual(['bld-base']);
    expect(report.geojsonWarnings).toContainEqual(expect.objectContaining({ kind: 'floor_geometry_ignored', fid: 'a2', geometry_type: 'Point' }));
    expect(report.floorsByBuilding[0]).toMatchObject({ floor_count: 2, floor_nos: [1, 2] });
  });

  it('validates shared footprints by UID without depending on building names or codes', () => {
    const source = (footprintUid: string | undefined) => Buffer.from(JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: null, properties: { fid: 'a9-1', building_uid: 'bld-a', floor_no: 1, base_height: 0, top_height: 3 } },
        { type: 'Feature', geometry: null, properties: { fid: 'a9-2', building_uid: 'bld-a', floor_no: 2, base_height: 3, top_height: 6, ...(footprintUid ? { footprint_uid: footprintUid } : {}) } },
        { type: 'Feature', geometry: null, properties: { fid: 'hall-1', building_uid: 'bld-hall', floor_no: 1, base_height: 0, top_height: 5 } },
      ],
    }));
    const buildingsWithHall = [
      { id: 'owner', properties: { uid: 'bld-a', code: 'owner-building' } },
      { id: 'base', properties: { uid: 'bld-hall', code: 'shared-base' } },
    ];

    const valid = parseAndValidateBuildingFloorsGeoJson(source('bld-hall'), buildingsWithHall);
    expect(valid.issues).toEqual([]);
    expect(valid.footprintRows).toEqual([
      expect.objectContaining({ building_uid: 'bld-a', floor_no: 2, footprint_uid: 'bld-hall' }),
    ]);
    expect(valid.warnings).toContainEqual(expect.objectContaining({
      kind: 'footprint_uid_target_has_own_floors', footprint_uid: 'bld-hall',
    }));
  });

  it('reports missing required fields, duplicate fid, sequence gaps, invalid heights, and non-number types', () => {
    const source = Buffer.from(JSON.stringify({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', geometry: null, properties: { fid: 'same', building_uid: 'bld-a', floor_no: 1, base_height: '0', top_height: 3 } },
        { type: 'Feature', geometry: null, properties: { fid: 'same', building_uid: 'missing', floor_no: 3, base_height: 4, top_height: 3 } },
        { type: 'Feature', geometry: null, properties: { building_uid: 'bld-a', floor_no: 2, base_height: 4, top_height: 'NaN' } },
      ],
    }));
    const report = parseAndValidateBuildingFloorsGeoJson(source, buildings);
    expect(report.issues.join('\n')).toMatch(/duplicate fid/);
    expect(report.issues.join('\n')).toMatch(/building_uid 'missing' does not exist/);
    expect(report.issues.join('\n')).toMatch(/floor_no sequence must be 1\.\.N/);
    expect(report.issues.join('\n')).toMatch(/top_height must be greater/);
    expect(report.issues.join('\n')).toMatch(/fid is required/);
    expect(report.geojsonWarnings.filter((warning) => warning.kind === 'numeric_property_is_not_json_number')).toHaveLength(2);
  });

  it('rejects malformed GeoJSON collections and invalid UTF-8', () => {
    expect(() => parseAndValidateBuildingFloorsGeoJson('{"type":"Feature"}', buildings))
      .toThrow(/FeatureCollection/);
    expect(() => parseAndValidateBuildingFloorsGeoJson(Buffer.from([0xff, 0xfe]), buildings))
      .toThrow(/valid UTF-8/);
  });

  it('detects a buildings-layer export before producing per-floor field errors', () => {
    const source = Buffer.from(JSON.stringify({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature', geometry: { type: 'Polygon', coordinates: [] },
        properties: { fid: 1, uid: 'bld-1', code: 'A1', name: 'A1', num_floors: 7, height: 14 },
      }],
    }));
    expect(() => parseAndValidateBuildingFloorsGeoJson(source, buildings))
      .toThrow(/nguồn tầng có vẻ là layer buildings/);
  });
});

describe('published checksum no-op behavior', () => {
  it('imports A, publishes B, then imports A again because A is now retired', () => {
    let publishedChecksum: string | null = null;
    const importAndPublish = (checksum: string) => {
      const noOp = isPublishedChecksumNoOp(publishedChecksum, checksum);
      if (!noOp) publishedChecksum = checksum;
      return noOp;
    };

    expect(importAndPublish('A')).toBe(false);
    expect(importAndPublish('B')).toBe(false);
    expect(importAndPublish('A')).toBe(false);
    expect(importAndPublish('A')).toBe(true);
  });
});

describe('floor source selection', () => {
  it('rejects ambiguous simultaneous GeoJSON and CSV inputs and requires GeoJSON otherwise', () => {
    expect(() => validateFloorSourceSelection(true, true)).toThrow(/Ambiguous floor source/);
    expect(() => validateFloorSourceSelection(false, false)).toThrow(/building_floors\.geojson is required/);
    expect(() => validateFloorSourceSelection(true, false)).not.toThrow();
  });
});

describe('facility import planning from GeoJSON plus CSV floors', () => {
  it('uses CSV rows as real floors and does not seed floors', () => {
    const plan = prepareImportLayers(layersFromFixture(), parseAndValidateBuildingFloors(floorsFixture, buildingFeatures));

    expect(plan.plannedFloorCount).toBe(5);
    expect(plan.floorRows).toHaveLength(5);
    expect(plan.buildings.find((building) => building.code === 'A9')).toMatchObject({ numFloors: 2, height: 6, extrusionEligible: true });
    expect(plan.buildings.every((building) => !building.qualityFlags.includes('height_review_required'))).toBe(true);
    expect(plan.duplicateBuildingCodes).toEqual([]);
  });

  it('requires building uid and preserves allowed duplicate display codes', () => {
    const missingUid = structuredClone(fixture);
    delete missingUid.features.find((feature: { properties: { _layer: string } }) => feature.properties._layer === 'buildings').properties.uid;

    expect(() => prepareImport(missingUid)).toThrow(ImportPlanError);
    expect(() => prepareImport(missingUid)).toThrow(/missing required properties\.uid/);

    const duplicateCode = structuredClone(fixture);
    duplicateCode.features.find((feature: { id: number }) => feature.id === 29).properties.code = 'D6';
    const layers = layersFromFixture();
    const mutatedLayers = structuredClone(layers);
    mutatedLayers.buildings.features.find((feature: { id: number }) => feature.id === 29).properties.code = 'D6';
    const plan = prepareImportLayers(mutatedLayers, parseAndValidateBuildingFloors(floorsFixture, buildingFeatures));
    expect(plan.buildings.filter((building) => building.code === 'D6')).toHaveLength(2);
    expect(duplicateCode.features.find((feature: { id: number }) => feature.id === 29).properties.code).toBe('D6');
  });

  it('generates deterministic version-5 UUIDs for synthetic spaces and gates', () => {
    const first = stableUuid('space:building-1:12:study_area:1');
    expect(first).toBe(stableUuid('space:building-1:12:study_area:1'));
    expect(first).not.toBe(stableUuid('space:building-1:13:study_area:1'));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
