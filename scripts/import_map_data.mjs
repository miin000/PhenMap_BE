import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import {
  parseAndValidateBuildingFloors,
  parseAndValidateBuildingFloorsGeoJson,
} from "./building_floors_csv.mjs";

const { Client } = pg;
const IMPORT_LOCK_KEY = [74128, 104];
const PROTECTED_BRANCHES = new Set(["main", "master", "prod", "production"]);
const INPUT_LAYERS = new Set(["campus_boundary", "buildings", "parking_lots", "spaces", "gates"]);
const STATIC_LAYERS = new Set(["clipped", "green_sports", "paths"]);
const SOURCE_FILES = [
  { layer: "buildings", name: "buildings.geojson" },
  { layer: "parking_lots", name: "parking_lots.geojson" },
  { layer: "campus_boundary", name: "campus_boundary.geojson" },
];
const FLOOR_GEOJSON_FILE = "building_floors.geojson";
const FLOOR_CSV_FILE = "building_floors.csv";
const IGNORED_FILES = ["green_sports.geojson", "paths.geojson"];
const UUID_NAMESPACE = "74e18cd7-913d-5bb8-91d4-9f6a1b0b22a9";
function syntheticSpaceForFloor(floor) {
  const buildingType = String(floor.building.buildingType ?? "").trim().toLowerCase();
  const category = buildingType === "cong_vu"
    ? { type: "office", label: "Công vụ" }
    : buildingType === "cang_tin"
      ? { type: "canteen", label: "Căng tin" }
      : { type: "study_area", label: "Khu học tập" };
  return {
    buildingUid: floor.building.uid,
    buildingCode: floor.building.code,
    buildingType,
    floorNumber: floor.floorNumber,
    ...category,
    name: `${category.label} ${floor.building.code} · tầng ${floor.floorNumber}`,
  };
}

export class ImportPlanError extends Error {
  constructor(issues) {
    super(`GeoJSON import validation failed: ${issues.join("; ")}`);
    this.name = "ImportPlanError";
    this.issues = issues;
  }
}

function getFeatureId(feature, index, layer) {
  const fid = feature.id ?? feature.properties?.fid;
  if (fid === undefined || fid === null || String(fid).trim() === "") {
    throw new ImportPlanError([`${layer}[${index}] is missing a stable GeoJSON feature id.`]);
  }
  return String(fid);
}

function getUid(properties, index, layer, required) {
  const raw = properties.uid;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    if (required) throw new ImportPlanError([`${layer}[${index}] is missing required properties.uid.`]);
    return null;
  }
  if (typeof raw !== "string") {
    throw new ImportPlanError([`${layer}[${index}].properties.uid must be a string.`]);
  }
  return raw.trim();
}

function assertGeometry(feature, index, layer, expected) {
  const geometry = feature.geometry;
  if (!geometry || !expected.includes(geometry.type) || !Array.isArray(geometry.coordinates)) {
    throw new ImportPlanError([
      `${layer}[${index}] geometry must be ${expected.join(" or ")} with coordinates.`,
    ]);
  }
  if (geometry.coordinates.length === 0) {
    throw new ImportPlanError([`${layer}[${index}] geometry coordinates are empty.`]);
  }
  const reason = polygonGeometryProblem(geometry);
  if (reason) throw new ImportPlanError([`${layer}[${index}] geometry is invalid: ${reason}.`]);
}

function samePoint(a, b) { return a[0] === b[0] && a[1] === b[1]; }

function orientation(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment(a, b, p) {
  return Math.min(a[0], b[0]) <= p[0] && p[0] <= Math.max(a[0], b[0]) &&
    Math.min(a[1], b[1]) <= p[1] && p[1] <= Math.max(a[1], b[1]);
}

function segmentsIntersect(a, b, c, d) {
  const abC = orientation(a, b, c);
  const abD = orientation(a, b, d);
  const cdA = orientation(c, d, a);
  const cdB = orientation(c, d, b);
  if (((abC > 0 && abD < 0) || (abC < 0 && abD > 0)) &&
      ((cdA > 0 && cdB < 0) || (cdA < 0 && cdB > 0))) return true;
  return (abC === 0 && onSegment(a, b, c)) || (abD === 0 && onSegment(a, b, d)) ||
    (cdA === 0 && onSegment(c, d, a)) || (cdB === 0 && onSegment(c, d, b));
}

function ringProblem(ring) {
  if (!Array.isArray(ring) || ring.length < 4) return "ring has fewer than four positions";
  if (!ring.every((point) => Array.isArray(point) && point.length >= 2 &&
      Number.isFinite(point[0]) && Number.isFinite(point[1]) &&
      Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90)) return "ring contains invalid WGS84 coordinates";
  if (!samePoint(ring[0], ring.at(-1))) return "ring is not closed";
  const distinct = new Set(ring.slice(0, -1).map(([x, y]) => `${x},${y}`));
  if (distinct.size < 3) return "ring has fewer than three distinct positions";
  let twiceArea = 0;
  for (let index = 0; index < ring.length - 1; index++) {
    twiceArea += ring[index][0] * ring[index + 1][1] - ring[index + 1][0] * ring[index][1];
  }
  if (Math.abs(twiceArea) < 1e-14) return "ring has zero area";
  const edgeCount = ring.length - 1;
  for (let first = 0; first < edgeCount; first++) {
    for (let second = first + 1; second < edgeCount; second++) {
      if (second === first + 1 || (first === 0 && second === edgeCount - 1)) continue;
      if (segmentsIntersect(ring[first], ring[first + 1], ring[second], ring[second + 1])) return "ring self-intersects";
    }
  }
  return null;
}

function pointInRing(point, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]; const b = ring[j];
    const crosses = ((a[1] > point[1]) !== (b[1] > point[1])) &&
      point[0] < ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1]) + a[0];
    if (crosses) inside = !inside;
  }
  return inside;
}

function polygonProblem(polygon) {
  if (!Array.isArray(polygon) || polygon.length === 0) return "polygon has no rings";
  for (const ring of polygon) {
    const issue = ringProblem(ring);
    if (issue) return issue;
  }
  const outer = polygon[0];
  for (let holeIndex = 1; holeIndex < polygon.length; holeIndex++) {
    const hole = polygon[holeIndex];
    if (!pointInRing(hole[0], outer)) return "interior ring lies outside the exterior ring";
    for (let i = 0; i < hole.length - 1; i++) {
      for (let j = 0; j < outer.length - 1; j++) {
        if (segmentsIntersect(hole[i], hole[i + 1], outer[j], outer[j + 1])) return "interior ring intersects the exterior ring";
      }
    }
    for (let otherIndex = 1; otherIndex < holeIndex; otherIndex++) {
      const other = polygon[otherIndex];
      if (pointInRing(hole[0], other) || pointInRing(other[0], hole)) return "interior rings overlap";
      for (let i = 0; i < hole.length - 1; i++) for (let j = 0; j < other.length - 1; j++) {
        if (segmentsIntersect(hole[i], hole[i + 1], other[j], other[j + 1])) return "interior rings intersect";
      }
    }
  }
  return null;
}

function polygonGeometryProblem(geometry) {
  if (geometry.type === "Polygon") return polygonProblem(geometry.coordinates);
  if (geometry.type === "MultiPolygon") {
    if (!Array.isArray(geometry.coordinates) || geometry.coordinates.length === 0) return "multipolygon has no polygons";
    for (const polygon of geometry.coordinates) {
      const issue = polygonProblem(polygon);
      if (issue) return issue;
    }
  }
  return null;
}

function sourceAttributes(properties) {
  const { _layer, ...attributes } = properties;
  return attributes;
}

function numericOrNull(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function prepareImport(collection) {
  if (collection?.type !== "FeatureCollection" || !Array.isArray(collection.features)) {
    throw new ImportPlanError(["Source must be a GeoJSON FeatureCollection."]);
  }

  const layers = {};
  const issues = [];
  for (const [index, feature] of collection.features.entries()) {
    const layer = feature?.properties?._layer;
    if (typeof layer !== "string" || !layer) {
      issues.push(`feature[${index}] is missing properties._layer.`);
      continue;
    }
    (layers[layer] ??= { type: "FeatureCollection", features: [] }).features.push(feature);
  }
  if (issues.length) throw new ImportPlanError(issues);
  return prepareImportLayers(layers);
}

export function prepareImportLayers(layerCollections, floorImport = null) {
  const collection = { type: "FeatureCollection", features: [] };
  const fileIssues = [];
  for (const [layer, source] of Object.entries(layerCollections ?? {})) {
    if (source?.type !== "FeatureCollection" || !Array.isArray(source.features)) {
      fileIssues.push(`${layer}.geojson must be a GeoJSON FeatureCollection.`);
      continue;
    }
    for (const feature of source.features) {
      collection.features.push({
        ...feature,
        properties: { ...(feature?.properties ?? {}), _layer: layer },
      });
    }
  }
  if (fileIssues.length) throw new ImportPlanError(fileIssues);

  const counts = {};
  const campusFeatures = [];
  const buildings = [];
  const parkingLots = [];
  const spaces = [];
  const gates = [];
  const ignoredStaticCounts = {};
  const errors = [];
  const seenUids = new Map();
  const seenSourceKeys = new Map();

  for (const [index, feature] of collection.features.entries()) {
    const layer = feature?.properties?._layer;
    if (typeof layer !== "string" || !layer) {
      errors.push(`feature[${index}] is missing properties._layer.`);
      continue;
    }
    counts[layer] = (counts[layer] ?? 0) + 1;
    if (STATIC_LAYERS.has(layer)) {
      ignoredStaticCounts[layer] = (ignoredStaticCounts[layer] ?? 0) + 1;
      continue;
    }
    if (!INPUT_LAYERS.has(layer)) {
      errors.push(`feature[${index}] uses unsupported layer '${layer}'.`);
      continue;
    }
    if (!feature.properties || typeof feature.properties !== "object") {
      errors.push(`${layer}[${index}] is missing properties.`);
      continue;
    }

    try {
      const sourceFid = getFeatureId(feature, index, layer);
      let expectedGeometry;
      if (layer === "campus_boundary" || layer === "buildings" || layer === "parking_lots" || layer === "spaces") {
        expectedGeometry = ["Polygon", "MultiPolygon"];
      } else {
        expectedGeometry = ["Point"];
      }
      assertGeometry(feature, index, layer, expectedGeometry);

      const properties = feature.properties;
      const uid = getUid(properties, index, layer, layer === "buildings" || layer === "parking_lots");
      const sourceCode = String(
        layer === "campus_boundary"
          ? properties.code ?? layer
          : layer === "parking_lots"
            ? properties.type ?? layer
            : properties.code ?? properties.type ?? layer,
      ).trim();
      if (!sourceCode) throw new ImportPlanError([`${layer}[${index}] has an empty source_code.`]);

      const uniqueScope = ["buildings", "parking_lots", "spaces", "gates"].includes(layer) ? layer : "campus";
      const sourceKey = `${uniqueScope}\u0000${sourceCode}\u0000${sourceFid}`;
      const uidKey = uid
        ? ["buildings", "parking_lots"].includes(layer) ? `source_uid\u0000${uid}` : `${uniqueScope}\u0000${uid}`
        : null;
      if (uidKey && seenUids.has(uidKey)) {
        errors.push(`${layer}[source_fid=${sourceFid}] duplicates uid from source feature ${seenUids.get(uidKey)}.`);
      } else if (uidKey) {
        seenUids.set(uidKey, sourceFid);
      }
      if (seenSourceKeys.has(sourceKey)) {
        errors.push(`${layer}[${index}] duplicates source key (${sourceCode}, ${sourceFid}).`);
      } else {
        seenSourceKeys.set(sourceKey, sourceFid);
      }

      const item = {
        layer,
        sourceCode,
        sourceFid,
        uid,
        geometry: feature.geometry,
        properties,
        sourceAttributes: sourceAttributes(properties),
      };

      if (layer === "campus_boundary") {
        item.name = String(properties.name ?? "Phenikaa");
        campusFeatures.push(item);
      } else if (layer === "buildings") {
        const code = String(properties.code ?? "").trim();
        const name = String(properties.name ?? code).trim();
        if (!code || !name) throw new ImportPlanError([`buildings[${index}] needs non-empty code and name.`]);
        item.code = code;
        item.name = name;
        item.buildingType = properties.type == null ? null : String(properties.type);
        item.status = properties.status == null ? null : String(properties.status);
        item.numFloors = 0;
        item.floorHeight = null;
        item.height = null;
        item.extrusionEligible = false;
        item.qualityFlags = ["floor_data_missing"];
        item.isFootprintOnly = false;
        buildings.push(item);
      } else if (layer === "parking_lots") {
        const name = String(properties.name ?? "").trim();
        if (!name) throw new ImportPlanError([`parking_lots[${index}] needs a non-empty name.`]);
        const parkingType = String(properties.type ?? "");
        item.name = name;
        item.capacity = numericOrNull(properties.capacity);
        item.vehicleType = parkingType === "bai_do_oto" ? "car" : parkingType === "bai_do_xe_may" ? "motorbike" : "mixed";
        parkingLots.push(item);
      } else if (layer === "spaces") {
        item.name = String(properties.name ?? "").trim();
        item.spaceType = String(properties.space_type ?? properties.type ?? "").trim();
        item.buildingCode = properties.building_code == null ? null : String(properties.building_code);
        item.floorNumber = numericOrNull(properties.floor_number);
        if (!item.name || !item.spaceType) throw new ImportPlanError([`spaces[${index}] needs name and type.`]);
        spaces.push(item);
      } else {
        item.name = String(properties.name ?? "").trim();
        item.cardRequired = Boolean(properties.card_required);
        if (!item.name) throw new ImportPlanError([`gates[${index}] needs a non-empty name.`]);
        gates.push(item);
      }
    } catch (error) {
      errors.push(...(error instanceof ImportPlanError ? error.issues : [`${layer}[${index}]: ${error.message}`]));
    }
  }

  if (campusFeatures.length !== 1) errors.push(`Expected one campus_boundary feature; found ${campusFeatures.length}.`);
  if (buildings.length === 0) errors.push("At least one building feature is required.");
  if (errors.length > 0) throw new ImportPlanError(errors);

  const buildingByUid = new Map(buildings.map((building) => [building.uid, building]));
  const floorRows = [];
  const floorsByOwner = new Map();
  for (const row of floorImport?.rows ?? []) {
    const owner = buildingByUid.get(row.buildingUid);
    const footprintBuilding = buildingByUid.get(row.effectiveFootprintUid);
    if (!owner || !footprintBuilding || row.floorNo === null || row.baseHeight === null || row.topHeight === null) continue;
    const floor = {
      sourceFid: row.fid,
      building: owner,
      footprintBuilding,
      floorNumber: row.floorNo,
      baseHeight: row.baseHeight,
      topHeight: row.topHeight,
      footprintUid: row.footprintUid,
    };
    floorRows.push(floor);
    const group = floorsByOwner.get(owner.uid) ?? [];
    group.push(floor);
    floorsByOwner.set(owner.uid, group);
  }
  const footprintOnlyUids = new Set(floorImport?.footprintOnlyUids ?? []);
  for (const building of buildings) {
    const floors = floorsByOwner.get(building.uid) ?? [];
    building.numFloors = floors.length;
    building.height = floors.length > 0 ? Math.max(...floors.map((floor) => floor.topHeight)) : null;
    building.extrusionEligible = floors.length > 0 && building.height > 0;
    building.isFootprintOnly = footprintOnlyUids.has(building.uid);
    building.qualityFlags = floors.length > 0
      ? []
      : [building.isFootprintOnly ? "footprint_only" : "floor_data_missing"];
  }

  const codesByValue = new Map();
  for (const building of buildings) {
    const matches = codesByValue.get(building.code) ?? [];
    matches.push(building);
    codesByValue.set(building.code, matches);
  }
  const duplicateBuildingCodes = [...codesByValue]
    .filter(([, features]) => features.length > 1)
    .map(([code, features]) => ({ code, sourceFids: features.map((feature) => feature.sourceFid), uids: features.map((feature) => feature.uid) }));
  const syntheticSpaceSeeds = spaces.length > 0 ? [] : floorRows.map(syntheticSpaceForFloor);
  const plannedSyntheticSpaceCount = syntheticSpaceSeeds.length;
  return {
    counts,
    ignoredStaticCounts,
    campus: campusFeatures[0],
    buildings,
    parkingLots,
    spaces,
    syntheticSpaceSeeds,
    gates,
    floorRows,
    buildingsWithoutFloors: buildings.filter((building) => building.numFloors === 0).map(({ uid, code, sourceFid, isFootprintOnly }) => ({ uid, code, sourceFid, isFootprintOnly })),
    footprintOnlyBuildings: buildings.filter((building) => building.isFootprintOnly).map(({ uid, code, sourceFid }) => ({ uid, code, sourceFid })),
    heightReview: [],
    heightWarnings: floorImport?.heightWarnings ?? [],
    duplicateBuildingCodes,
    plannedFloorCount: floorRows.length,
    plannedSyntheticSpaceCount,
    plannedSyntheticGateCount: gates.length === 0 ? 2 : 0,
    spatialFeatures: [...campusFeatures, ...buildings, ...parkingLots, ...spaces, ...gates],
  };
}

export function stableUuid(name) {
  const namespace = Buffer.from(UUID_NAMESPACE.replaceAll("-", ""), "hex");
  const digest = createHash("sha1").update(namespace).update(name).digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isPublishedChecksumNoOp(publishedChecksum, sourceChecksum) {
  return Boolean(publishedChecksum && publishedChecksum === sourceChecksum);
}

export function validateFloorSourceSelection(geoJsonExists, csvExists) {
  if (geoJsonExists && csvExists) {
    throw new ImportPlanError([
      `Ambiguous floor source: both ${FLOOR_GEOJSON_FILE} and ${FLOOR_CSV_FILE} exist; remove one before importing.`,
    ]);
  }
  if (!geoJsonExists) {
    throw new ImportPlanError([`${FLOOR_GEOJSON_FILE} is required as the floor source.`]);
  }
}

export function validateImportTarget({ branch, targetBranch, connectionString, expectedEndpoint, branchId }) {
  branch = branch?.trim();
  targetBranch = targetBranch?.trim();
  if (!branch || !targetBranch || branch !== targetBranch || PROTECTED_BRANCHES.has(branch.toLowerCase())) {
    throw new Error("Import requires matching non-production NEON_BRANCH and MIGRATION_TARGET_BRANCH values.");
  }
  if (branch !== "dev") throw new Error("Source imports are restricted to the confirmed dev branch.");

  if (!connectionString) throw new Error("DATABASE_URL_UNPOOLED is required for map import.");
  const parsed = new URL(connectionString);
  const host = parsed.hostname.toLowerCase();
  if (host.includes("-pooler")) throw new Error("Map imports require a direct endpoint without -pooler.");
  const endpointId = host.match(/^(ep-[a-z0-9-]+)\./)?.[1];
  const expected = expectedEndpoint?.trim().toLowerCase();
  if (!expected || !/^ep-[a-z0-9-]+$/.test(expected)) {
    throw new Error("MIGRATION_EXPECTED_ENDPOINT must be set to a Neon endpoint id.");
  }
  if (!endpointId || endpointId !== expected) {
    throw new Error("DATABASE_URL_UNPOOLED endpoint does not match the expected Neon endpoint.");
  }
  if (parsed.searchParams.get("sslmode")?.toLowerCase() === "require") {
    parsed.searchParams.set("uselibpqcompat", "true");
  }
  console.log(`Import target branch=${branch}${branchId ? `; branch_id=${branchId}` : ""}; endpoint=${endpointId}`);
  return parsed.toString();
}

function getDatabaseConnection() {
  return validateImportTarget({
    branch: process.env.NEON_BRANCH,
    targetBranch: process.env.MIGRATION_TARGET_BRANCH,
    connectionString: process.env.DATABASE_URL_UNPOOLED,
    expectedEndpoint: process.env.MIGRATION_EXPECTED_ENDPOINT,
    branchId: process.env.NEON_BRANCH_ID,
  });
}

async function validateGeometry(client, plan) {
  const errors = [];
  for (const feature of plan.spatialFeatures) {
    try {
      const result = await client.query(
        `SELECT (detail).valid AS valid, (detail).reason AS reason
         FROM (SELECT ST_IsValidDetail(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326)) AS detail) AS checked`,
        [JSON.stringify(feature.geometry)],
      );
      const detail = result.rows[0];
      if (!detail?.valid) {
        errors.push({ layer: feature.layer, source_fid: feature.sourceFid, reason: detail?.reason ?? "invalid geometry" });
      }
    } catch (error) {
      errors.push({ layer: feature.layer, source_fid: feature.sourceFid, reason: error.message });
    }
  }
  return errors;
}

async function resolveEntity(client, table, { uid = null, sourceCode, sourceFid, extra = {} }) {
  const byUid = uid
    ? await client.query(`SELECT id FROM facility.${table} WHERE uid=$1`, [uid])
    : { rows: [] };
  const bySource = await client.query(
    `SELECT id FROM facility.${table} WHERE source_code=$1 AND source_fid=$2`,
    [sourceCode, sourceFid],
  );
  if (byUid.rows[0] && bySource.rows[0] && byUid.rows[0].id !== bySource.rows[0].id) {
    throw new Error(`${table} uid and secondary source key resolve to different entities (${sourceCode}, ${sourceFid}).`);
  }
  const existing = byUid.rows[0] ?? bySource.rows[0];
  if (existing) {
    const updateFields = ["source_code=$2", "source_fid=$3"];
    const values = [existing.id, sourceCode, sourceFid];
    if (uid) {
      updateFields.push("uid=$4");
      values.push(uid);
    }
    for (const [key, value] of Object.entries(extra)) {
      values.push(value);
      updateFields.push(`${key}=$${values.length}`);
    }
    const update = await client.query(
      `UPDATE facility.${table} SET ${updateFields.join(", ")} WHERE id=$1 RETURNING id`,
      values,
    );
    return update.rows[0].id;
  }

  const columns = ["source_code", "source_fid", ...Object.keys(extra)];
  const values = [sourceCode, sourceFid, ...Object.values(extra)];
  if (uid) {
    columns.unshift("uid");
    values.unshift(uid);
  }
  const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");
  const inserted = await client.query(
    `INSERT INTO facility.${table} (${columns.join(", ")}) VALUES (${placeholders}) RETURNING id`,
    values,
  );
  return inserted.rows[0].id;
}

async function upsertCampus(client, plan, datasetVersionId) {
  const feature = plan.campus;
  const campusId = await resolveEntity(client, "campus", {
    sourceCode: feature.sourceCode,
    sourceFid: feature.sourceFid,
  });
  await client.query(
    `INSERT INTO facility.campus_version (campus_id, dataset_version_id, name, boundary)
     VALUES ($1, $2, $3, ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($4), 4326)))
     ON CONFLICT (campus_id, dataset_version_id) DO UPDATE SET name=EXCLUDED.name, boundary=EXCLUDED.boundary`,
    [campusId, datasetVersionId, feature.name, JSON.stringify(feature.geometry)],
  );
  return campusId;
}

async function upsertBuilding(client, feature, campusId, datasetVersionId) {
  const buildingId = await resolveEntity(client, "building", {
    uid: feature.uid,
    sourceCode: feature.sourceCode,
    sourceFid: feature.sourceFid,
    extra: { campus_id: campusId },
  });
  const result = await client.query(
    `INSERT INTO facility.building_version
       (building_id, dataset_version_id, name, code, building_type, status, footprint,
        num_floors, floor_height_m, height_m, extrusion_eligible, quality_flags, source_attributes,is_footprint_only)
     VALUES ($1,$2,$3,$4,$5,$6,ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($7),4326)),
        $8,$9,$10,$11,$12,$13::jsonb,$14)
     ON CONFLICT (building_id,dataset_version_id) DO UPDATE SET
       name=EXCLUDED.name, code=EXCLUDED.code, building_type=EXCLUDED.building_type,
       status=EXCLUDED.status, footprint=EXCLUDED.footprint, num_floors=EXCLUDED.num_floors,
       floor_height_m=EXCLUDED.floor_height_m, height_m=EXCLUDED.height_m,
       extrusion_eligible=EXCLUDED.extrusion_eligible, quality_flags=EXCLUDED.quality_flags,
       source_attributes=EXCLUDED.source_attributes,is_footprint_only=EXCLUDED.is_footprint_only
     RETURNING id`,
    [buildingId, datasetVersionId, feature.name, feature.code, feature.buildingType, feature.status,
      JSON.stringify(feature.geometry), feature.numFloors, feature.floorHeight, feature.height,
      feature.extrusionEligible, feature.qualityFlags, JSON.stringify(feature.sourceAttributes), feature.isFootprintOnly],
  );
  return { id: buildingId, versionId: result.rows[0].id, code: feature.code, numFloors: feature.numFloors };
}

async function upsertParkingLot(client, feature, campusId, datasetVersionId) {
  const parkingLotId = await resolveEntity(client, "parking_lot", {
    uid: feature.uid,
    sourceCode: feature.sourceCode,
    sourceFid: feature.sourceFid,
    extra: { campus_id: campusId },
  });
  await client.query(
    `INSERT INTO facility.parking_lot_version
       (parking_lot_id,dataset_version_id,name,capacity,vehicle_type,geom,source_attributes)
     VALUES ($1,$2,$3,$4,$5,ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($6),4326)),$7::jsonb)
     ON CONFLICT (parking_lot_id,dataset_version_id) DO UPDATE SET
       name=EXCLUDED.name, capacity=EXCLUDED.capacity, vehicle_type=EXCLUDED.vehicle_type,
       geom=EXCLUDED.geom, source_attributes=EXCLUDED.source_attributes`,
    [parkingLotId, datasetVersionId, feature.name, feature.capacity, feature.vehicleType,
      JSON.stringify(feature.geometry), JSON.stringify(feature.sourceAttributes)],
  );
}

async function ensureFloor(client, building, footprintBuilding, floor, datasetVersionId) {
  const inserted = await client.query(
    `INSERT INTO facility.floor (building_id,floor_number) VALUES ($1,$2)
     ON CONFLICT (building_id,floor_number) DO UPDATE SET floor_number=EXCLUDED.floor_number RETURNING id`,
    [building.id, floor.floorNumber],
  );
  const floorId = inserted.rows[0].id;
  await client.query(
    `INSERT INTO facility.floor_version
       (floor_id,building_version_id,dataset_version_id,elevation_m,geom,source_attributes,is_synthetic,
        base_height_m,top_height_m,footprint_building_id)
     VALUES ($1,$2,$3,$4,ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($5),4326)),$6::jsonb,false,$7,$8,$9)
     ON CONFLICT (floor_id,dataset_version_id) DO UPDATE SET
       building_version_id=EXCLUDED.building_version_id,elevation_m=EXCLUDED.elevation_m,
       geom=EXCLUDED.geom,source_attributes=EXCLUDED.source_attributes,is_synthetic=false,
       base_height_m=EXCLUDED.base_height_m,top_height_m=EXCLUDED.top_height_m,
       footprint_building_id=EXCLUDED.footprint_building_id`,
    [floorId, building.versionId, datasetVersionId, floor.baseHeight,
      JSON.stringify(footprintBuilding.geometry), JSON.stringify({ source: "building_floors.geojson", fid: floor.sourceFid,
        building_uid: floor.building.uid, footprint_uid: floor.footprintUid }),
      floor.baseHeight, floor.topHeight, footprintBuilding.id],
  );
  return floorId;
}

async function upsertSpace(client, feature, floorId, datasetVersionId, options = {}) {
  const { syntheticId = null } = options;
  let spaceId;
  if (syntheticId) {
    spaceId = syntheticId;
    await client.query(
      `INSERT INTO facility.space (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`,
      [spaceId],
    );
  } else {
    spaceId = await resolveEntity(client, "space", {
      uid: feature.uid,
      sourceCode: feature.sourceCode,
      sourceFid: feature.sourceFid,
    });
  }

  const common = `ON CONFLICT (space_id,dataset_version_id) DO UPDATE SET
      floor_id=EXCLUDED.floor_id,code=EXCLUDED.code,name=EXCLUDED.name,
      space_type=EXCLUDED.space_type,geom=EXCLUDED.geom,capacity=EXCLUDED.capacity,
      source_attributes=EXCLUDED.source_attributes,is_synthetic=EXCLUDED.is_synthetic
    RETURNING id`;
  const result = syntheticId
    ? await client.query(
        `WITH generated AS (
           SELECT fv.geom
           FROM facility.floor_version fv WHERE fv.floor_id=$2 AND fv.dataset_version_id=$3
         )
         INSERT INTO facility.space_version
           (space_id,floor_id,dataset_version_id,code,name,space_type,geom,capacity,source_attributes,is_synthetic)
         SELECT $1,$2,$3,$4,$5,$6,generated.geom,$7,$8::jsonb,true
         FROM generated WHERE NOT ST_IsEmpty(generated.geom)
         ${common}`,
        [spaceId, floorId, datasetVersionId, feature.properties.code ?? null, feature.name,
          feature.spaceType, feature.properties.capacity ?? null, JSON.stringify(feature.sourceAttributes)],
      )
    : await client.query(
        `INSERT INTO facility.space_version
           (space_id,floor_id,dataset_version_id,code,name,space_type,geom,capacity,source_attributes,is_synthetic)
         VALUES ($1,$2,$3,$4,$5,$6,ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON($7),4326)),$8,$9::jsonb,false)
         ${common}`,
        [spaceId, floorId, datasetVersionId, feature.properties.code ?? null, feature.name,
          feature.spaceType, JSON.stringify(feature.geometry), feature.properties.capacity ?? null,
          JSON.stringify(feature.sourceAttributes)],
      );
  if (!result.rows[0]) throw new Error(`Could not build non-empty geometry for space '${feature.name}'.`);
  return spaceId;
}

async function upsertGate(client, feature, campusId, datasetVersionId, options = {}) {
  const { synthetic = false, stableId = null, fraction = null } = options;
  let gateId;
  if (stableId) {
    gateId = stableId;
    await client.query(
      `INSERT INTO facility.gate (id,campus_id,source_code,source_fid)
       VALUES ($1,$2,'synthetic_gate',$3)
       ON CONFLICT (source_code,source_fid)
         WHERE source_code IS NOT NULL AND source_fid IS NOT NULL
       DO UPDATE SET campus_id=EXCLUDED.campus_id RETURNING id`,
      [gateId, campusId, feature.sourceFid],
    );
    const row = await client.query("SELECT id FROM facility.gate WHERE source_code='synthetic_gate' AND source_fid=$1", [feature.sourceFid]);
    gateId = row.rows[0].id;
  } else {
    gateId = await resolveEntity(client, "gate", {
      uid: feature.uid,
      sourceCode: feature.sourceCode,
      sourceFid: feature.sourceFid,
      extra: { campus_id: campusId },
    });
  }
  const upsert = `ON CONFLICT (gate_id,dataset_version_id) DO UPDATE SET name=EXCLUDED.name,
      card_required=EXCLUDED.card_required,geom=EXCLUDED.geom,
      source_attributes=EXCLUDED.source_attributes,is_synthetic=EXCLUDED.is_synthetic`;
  if (synthetic) {
    await client.query(
      `INSERT INTO facility.gate_version (gate_id,dataset_version_id,name,card_required,geom,source_attributes,is_synthetic)
       SELECT $1,$2,$3,false,
         ST_LineInterpolatePoint(ST_ExteriorRing(ST_GeometryN(cv.boundary,1)),$4),$5::jsonb,true
       FROM facility.campus_version cv WHERE cv.campus_id=$6 AND cv.dataset_version_id=$2
       ${upsert}`,
      [gateId, datasetVersionId, feature.name, fraction, JSON.stringify(feature.sourceAttributes), campusId],
    );
  } else {
    await client.query(
      `INSERT INTO facility.gate_version (gate_id,dataset_version_id,name,card_required,geom,source_attributes,is_synthetic)
       VALUES ($1,$2,$3,$4,ST_SetSRID(ST_GeomFromGeoJSON($5),4326),$6::jsonb,false)
       ${upsert}`,
      [gateId, datasetVersionId, feature.name, feature.cardRequired,
        JSON.stringify(feature.geometry), JSON.stringify(feature.sourceAttributes)],
    );
  }
}

async function createSyntheticSpaces(client, seeds, buildingsByUid, datasetVersionId, floorIds) {
  let count = 0;
  for (const seed of seeds) {
    const building = buildingsByUid.get(seed.buildingUid);
    if (!building) throw new Error(`Synthetic space references missing building uid '${seed.buildingUid}'.`);
    const floorId = floorIds.get(`${building.id}:${seed.floorNumber}`);
    if (!floorId) continue;
    const id = stableUuid(`space:${seed.buildingUid}:${seed.floorNumber}:${seed.type}`);
    const feature = {
      properties: { code: `SYN-${seed.buildingUid}-${seed.floorNumber}`, capacity: null },
      sourceAttributes: { seed: "floor_function_default_v1", building_type: seed.buildingType },
      name: seed.name,
      spaceType: seed.type,
    };
    await upsertSpace(client, feature, floorId, datasetVersionId, { syntheticId: id });
    count += 1;
  }
  return count;
}

async function createSyntheticGates(client, campusId, datasetVersionId) {
  const seeds = [
    { fid: "gate-01", fraction: 0.08, name: "Cổng tổng hợp 1" },
    { fid: "gate-02", fraction: 0.92, name: "Cổng tổng hợp 2" },
  ];
  for (const seed of seeds) {
    const id = stableUuid(`gate:${campusId}:${seed.fid}`);
    const feature = { sourceFid: seed.fid, name: seed.name, cardRequired: false, sourceAttributes: { seed: "small_facility_demo" } };
    await upsertGate(client, feature, campusId, datasetVersionId,
      { synthetic: true, stableId: id, fraction: seed.fraction });
  }
  return seeds.length;
}

async function importRows(client, plan, datasetVersionId) {
  const campusId = await upsertCampus(client, plan, datasetVersionId);
  const buildings = [];
  const buildingsByUid = new Map();
  const floorIds = new Map();
  for (const feature of plan.buildings) {
    const building = await upsertBuilding(client, feature, campusId, datasetVersionId);
    buildings.push(building);
    buildingsByUid.set(feature.uid, { ...building, geometry: feature.geometry, code: feature.code, buildingType: feature.buildingType });
  }
  for (const floor of plan.floorRows) {
    const building = buildingsByUid.get(floor.building.uid);
    const footprintBuilding = buildingsByUid.get(floor.footprintBuilding.uid);
    if (!building || !footprintBuilding) throw new Error(`Could not resolve building/footprint for floor fid=${floor.sourceFid}.`);
    const floorId = await ensureFloor(client, building, footprintBuilding, floor, datasetVersionId);
    floorIds.set(`${building.id}:${floor.floorNumber}`, floorId);
  }

  for (const feature of plan.parkingLots) await upsertParkingLot(client, feature, campusId, datasetVersionId);

  let syntheticSpaceCount = 0;
  if (plan.spaces.length > 0) {
    for (const feature of plan.spaces) {
      const building = buildings.find((item) => item.code === feature.buildingCode);
      if (!building || !feature.floorNumber || !Number.isInteger(feature.floorNumber)) {
        throw new Error(`Source space '${feature.name}' must reference an existing building_code and floor_number.`);
      }
      const floorId = floorIds.get(`${building.id}:${feature.floorNumber}`);
      if (!floorId) throw new Error(`Source space '${feature.name}' references a missing floor.`);
      await upsertSpace(client, feature, floorId, datasetVersionId);
    }
  } else {
    syntheticSpaceCount = await createSyntheticSpaces(client, plan.syntheticSpaceSeeds, buildingsByUid, datasetVersionId, floorIds);
  }

  let syntheticGateCount = 0;
  if (plan.gates.length > 0) {
    for (const feature of plan.gates) await upsertGate(client, feature, campusId, datasetVersionId);
  } else {
    syntheticGateCount = await createSyntheticGates(client, campusId, datasetVersionId);
  }

  return { campusId, floorCount: plan.floorRows.length, syntheticSpaceCount, syntheticGateCount };
}

async function loadSourceLayers(baseDirectory) {
  const layers = {};
  const checksum = createHash("sha256");
  for (const { layer, name } of SOURCE_FILES) {
    const bytes = await readFile(path.join(baseDirectory, "data", name));
    checksum.update(name).update("\0").update(bytes).update("\0");
    const collection = JSON.parse(bytes.toString("utf8"));
    if (collection?.type !== "FeatureCollection" || !Array.isArray(collection.features)) {
      throw new ImportPlanError([`${name} must be a GeoJSON FeatureCollection.`]);
    }
    layers[layer] = collection;
  }
  const floorGeoJsonPath = path.join(baseDirectory, "data", FLOOR_GEOJSON_FILE);
  const floorCsvPath = path.join(baseDirectory, "data", FLOOR_CSV_FILE);
  const floorGeoJsonExists = await readFile(floorGeoJsonPath).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  const floorCsvExists = await readFile(floorCsvPath).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  validateFloorSourceSelection(floorGeoJsonExists, floorCsvExists);
  const floorGeoJsonBytes = await readFile(floorGeoJsonPath);
  checksum.update(FLOOR_GEOJSON_FILE).update("\0").update(floorGeoJsonBytes).update("\0");
  let floorReport = null;
  let floorValidationIssues = [];
  try {
    floorReport = parseAndValidateBuildingFloorsGeoJson(floorGeoJsonBytes, layers.buildings.features);
  } catch (error) {
    floorValidationIssues = error.issues ?? [error.message];
  }
  const ignoredCounts = {};
  for (const name of IGNORED_FILES) {
    try {
      const bytes = await readFile(path.join(baseDirectory, "data", name));
      const collection = JSON.parse(bytes.toString("utf8"));
      if (collection?.type !== "FeatureCollection" || !Array.isArray(collection.features)) {
        ignoredCounts[name.replace(/\.geojson$/u, "")] = { count: null, warning: `${name} is not a FeatureCollection.` };
      } else {
        ignoredCounts[name.replace(/\.geojson$/u, "")] = { count: collection.features.length };
      }
    } catch (error) {
      if (error.code === "ENOENT") ignoredCounts[name.replace(/\.geojson$/u, "")] = { count: null, warning: `${name} not found.` };
      else throw error;
    }
  }
  return {
    layers,
    ignoredCounts,
    floorReport,
    floorValidationIssues,
    sourceChecksum: checksum.digest("hex"),
  };
}

function inspectSourceLayers(layers, ignoredCounts, floorReport, floorValidationIssues, sourceChecksum) {
  const counts = Object.fromEntries(Object.entries(layers).map(([layer, source]) => [layer, source.features.length]));
  if (floorReport?.sourceFeatureCount != null) counts.building_floor = floorReport.sourceFeatureCount;
  for (const [layer, detail] of Object.entries(ignoredCounts)) {
    if (detail.count !== null) counts[layer] = detail.count;
  }

  const uidByValue = new Map();
  const missingUids = [];
  const duplicateUids = [];
  const invalidGeometry = [];
  const duplicateCodes = new Map();
  const featureIssues = [];
  let sourceSpaceCount = 0;
  let sourceGateCount = 0;
  for (const [layer, source] of Object.entries(layers)) {
    if (STATIC_LAYERS.has(layer)) continue;
    for (const [index, feature] of source.features.entries()) {
      const sourceFid = feature?.id ?? feature?.properties?.fid ?? `index:${index}`;
      const label = `${layer}[source_fid=${sourceFid}]`;
      const properties = feature?.properties;
      if (!properties || typeof properties !== "object") {
        featureIssues.push(`${label}: missing properties object`);
        continue;
      }
      if (layer === "buildings" || layer === "parking_lots") {
        const uid = properties.uid;
        if (typeof uid !== "string" || uid.trim() === "") {
          missingUids.push({ layer, source_fid: String(sourceFid), value: uid ?? null, reason: uid == null ? "missing" : typeof uid !== "string" ? "not_string" : "empty" });
        } else {
          const normalizedUid = uid.trim();
          if (uidByValue.has(normalizedUid)) {
            duplicateUids.push({ uid: normalizedUid, features: [...uidByValue.get(normalizedUid), { layer, source_fid: String(sourceFid) }] });
            uidByValue.set(normalizedUid, [...uidByValue.get(normalizedUid), { layer, source_fid: String(sourceFid) }]);
          } else {
            uidByValue.set(normalizedUid, [{ layer, source_fid: String(sourceFid) }]);
          }
        }
      }
      const geomProblem = !feature.geometry || !["Polygon", "MultiPolygon"].includes(feature.geometry.type)
        ? "geometry must be Polygon or MultiPolygon"
        : polygonGeometryProblem(feature.geometry);
      if (geomProblem) invalidGeometry.push({ layer, source_fid: String(sourceFid), reason: geomProblem });
      if (layer === "buildings") {
        const code = String(properties.code ?? "").trim();
        if (code) {
          const features = duplicateCodes.get(code) ?? [];
          features.push({ source_fid: String(sourceFid), uid: typeof properties.uid === "string" ? properties.uid : null });
          duplicateCodes.set(code, features);
        }
      }
      if (layer === "spaces") sourceSpaceCount += 1;
      if (layer === "gates") sourceGateCount += 1;
    }
  }

  const duplicateBuildingCodes = [...duplicateCodes]
    .filter(([, features]) => features.length > 1)
    .map(([code, features]) => ({ code, features }));
  let plan = null;
  let planIssues = [];
  try {
    plan = prepareImportLayers(layers, floorReport ?? { rows: [], footprintOnlyUids: [], heightWarnings: [] });
  } catch (error) {
    planIssues = error instanceof ImportPlanError ? error.issues : [error.message];
  }
  const floorCount = floorReport?.totalFloorCount ?? 0;
  const plannedSyntheticSpaceCount = plan?.plannedSyntheticSpaceCount ?? 0;
  const plannedSyntheticGateCount = sourceGateCount > 0 ? 0 : 2;
  const syntheticSpaceTypeCounts = Object.fromEntries(
    [...(plan?.syntheticSpaceSeeds ?? []).reduce((counts, seed) => {
      counts.set(seed.type, (counts.get(seed.type) ?? 0) + 1);
      return counts;
    }, new Map())],
  );
  const floorViolations = floorReport?.issues ?? floorValidationIssues;
  const errors = [...floorValidationIssues, ...floorViolations, ...planIssues, ...featureIssues];
  const buildingFeatureByUid = new Map(layers.buildings.features.map((feature) => [feature.properties?.uid, feature]));
  const footprintOnlyBuildings = (floorReport?.footprintOnlyUids ?? []).map((uid) => {
    const feature = buildingFeatureByUid.get(uid);
    return { uid, code: feature?.properties?.code ?? null, source_fid: String(feature?.id ?? feature?.properties?.fid ?? "") };
  });
  const readyForImport = errors.length === 0 && missingUids.length === 0 && duplicateUids.length === 0 && invalidGeometry.length === 0;
  return {
    status: "dry-run",
    sourceChecksum,
    sourceFeaturesByLayer: counts,
    ignoredForDatabase: Object.fromEntries(Object.entries(ignoredCounts).map(([layer, detail]) => [layer, detail.count])),
    uidMissingOrInvalid: missingUids,
    uidDuplicates: duplicateUids,
    duplicateBuildingCodes,
    invalidGeometry,
    floorCount,
    previousSyntheticFloorCount: 176,
    floorsByBuilding: floorReport?.floorsByBuilding ?? [],
    floorViolations,
    floorsUsingFootprintUid: floorReport?.footprintRows ?? [],
    footprintOnlyBuildings,
    buildingsWithoutFloors: floorReport?.buildingsWithoutFloors ?? layers.buildings.features.map((feature) => ({
      uid: feature.properties?.uid ?? null,
      code: feature.properties?.code ?? null,
      source_fid: String(feature.id ?? feature.properties?.fid ?? ""),
    })),
    floorWarnings: floorReport?.warnings ?? [],
    floorSourceWarnings: floorReport?.geojsonWarnings ?? [],
    floorNumericTypesCorrect: !(floorReport?.geojsonWarnings ?? []).some(
      (warning) => warning.kind === "numeric_property_is_not_json_number",
    ),
    floorSourceFeatureCount: floorReport?.sourceFeatureCount ?? 0,
    buildingHeightWarnings: floorReport?.heightWarnings ?? [],
    height_review_required: [],
    planned: {
      floors: floorCount,
      spaces: sourceSpaceCount > 0 ? 0 : plannedSyntheticSpaceCount,
      syntheticSpaces: plannedSyntheticSpaceCount,
      syntheticSpacesByType: syntheticSpaceTypeCounts,
      gates: sourceGateCount > 0 ? 0 : plannedSyntheticGateCount,
      syntheticGates: plannedSyntheticGateCount,
    },
    validationErrors: errors,
    readyForImport,
    plan,
  };
}
async function importDataset({ sourcePath, sourceLayers, preparedPlan, sourceChecksum, sourceName, fixture, dryRun, rebuildPublished = false }) {
  const plan = preparedPlan ?? (sourceLayers ? prepareImportLayers(sourceLayers) : prepareImport(JSON.parse(await readFile(sourcePath, "utf8"))));
  if (!sourceChecksum) {
    const sourceBytes = await readFile(sourcePath);
    sourceChecksum = createHash("sha256").update(sourceBytes).digest("hex");
  }
  const connectionString = getDatabaseConnection();
  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();

  try {
    await client.query("SELECT pg_advisory_lock($1,$2)", IMPORT_LOCK_KEY);
    if (!dryRun) {
      const current = await client.query(
        "SELECT id, source_checksum FROM facility.dataset_version WHERE status='published' AND source_checksum=$1 LIMIT 1",
        [sourceChecksum],
      );
      if (!rebuildPublished && isPublishedChecksumNoOp(current.rows[0]?.source_checksum, sourceChecksum)) {
        return { noOp: true, sourceChecksum, counts: plan.counts, fixture };
      }
    }

    const geometryErrors = await validateGeometry(client, plan);
    if (geometryErrors.length > 0) {
      const error = new Error(`Geometry validation failed for ${geometryErrors.length} feature(s).`);
      error.geometryErrors = geometryErrors;
      throw error;
    }

    await client.query("BEGIN");
    try {
      const datasetVersionId = randomUUID();
      const version = await client.query(
        `INSERT INTO facility.dataset_version (id,version,source_name,source_checksum,status)
         VALUES ($1::uuid,$1,$2,$3,'loading') RETURNING id`,
        [datasetVersionId, fixture ? "facility-import-fixture" : sourceName ?? path.basename(sourcePath), sourceChecksum],
      );
      const publishedDatasetVersionId = version.rows[0].id;
      const counts = await importRows(client, plan, publishedDatasetVersionId);

      if (dryRun) {
        await client.query("ROLLBACK");
        return {
          noOp: false,
          dryRun: true,
          datasetVersionId: publishedDatasetVersionId,
          sourceChecksum,
          counts: plan.counts,
          ignoredStaticCounts: plan.ignoredStaticCounts,
          floorCount: counts.floorCount,
          syntheticSpaceCount: counts.syntheticSpaceCount,
          syntheticGateCount: counts.syntheticGateCount,
          heightReview: plan.heightReview,
          geometryErrors,
        };
      }

      await client.query("UPDATE facility.dataset_version SET status='retired' WHERE status='published'");
      await client.query(
        "UPDATE facility.dataset_version SET status='published',published_at=now() WHERE id=$1",
        [publishedDatasetVersionId],
      );
      await client.query(`
        INSERT INTO facility.outbox_event
          (event_type,correlation_id,aggregate_id,aggregate_version,schema_version,payload)
        VALUES ('dataset.version_published',$1::uuid,$2::uuid,1,1,
          jsonb_build_object('dataset_version',$2::text,'version',$2::text))
        ON CONFLICT (event_type,aggregate_id,aggregate_version) DO NOTHING`,
      [randomUUID(), publishedDatasetVersionId]);
      await client.query("COMMIT");
      return {
        noOp: false,
        datasetVersionId: publishedDatasetVersionId,
        sourceChecksum,
        counts: plan.counts,
        ignoredStaticCounts: plan.ignoredStaticCounts,
        floorCount: counts.floorCount,
        syntheticSpaceCount: counts.syntheticSpaceCount,
        syntheticGateCount: counts.syntheticGateCount,
        heightReview: plan.heightReview,
        geometryErrors,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      if (!dryRun) {
        const failedDatasetVersionId = randomUUID();
        await client.query(
          `INSERT INTO facility.dataset_version (id,version,source_name,source_checksum,status,error_summary)
           VALUES ($1::uuid,$1,$2,$3,'failed',$4)`,
          [failedDatasetVersionId, fixture ? "facility-import-fixture" : sourceName ?? path.basename(sourcePath), sourceChecksum, error.message.slice(0, 2000)],
        );
      }
      throw error;
    }
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1,$2)", IMPORT_LOCK_KEY);
    } finally {
      await client.end();
    }
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const fixture = args.has("--fixture");
  const dryRun = args.has("--dry-run");
  const confirmReal = args.has("--confirm-real-source");
  const rebuildPublished = args.has("--rebuild-published");
  if ([...args].some((arg) => !["--fixture", "--dry-run", "--confirm-real-source", "--rebuild-published"].includes(arg))) {
    throw new Error("Usage: npm run data:import -- [--fixture --dry-run | --confirm-real-source [--rebuild-published]]");
  }
  if (fixture && !dryRun) throw new Error("Fixture runs must include --fixture and --dry-run.");
  if (!fixture && !dryRun && !confirmReal) throw new Error("Real-source imports require --confirm-real-source after the dry-run is approved.");
  if (rebuildPublished && (!confirmReal || dryRun)) throw new Error("--rebuild-published requires --confirm-real-source and cannot be used with --dry-run.");

  const baseDirectory = process.cwd();
  if (dryRun) {
    let layers;
    let ignoredCounts;
    let floorReport;
    let floorValidationIssues = [];
    let sourceChecksum;
    if (fixture) {
      const sourcePath = path.join(baseDirectory, "test", "fixtures", "facility-import.fixture.geojson");
      const bytes = await readFile(sourcePath);
      const floorCsvBytes = await readFile(path.join(baseDirectory, "test", "fixtures", "building_floors.fixture.csv"));
      sourceChecksum = createHash("sha256").update(bytes).update(floorCsvBytes).digest("hex");
      const collection = JSON.parse(bytes.toString("utf8"));
      layers = {};
      for (const feature of collection.features) {
        const layer = feature.properties?._layer;
        (layers[layer] ??= { type: "FeatureCollection", features: [] }).features.push(feature);
      }
      try {
        floorReport = parseAndValidateBuildingFloors(floorCsvBytes, layers.buildings.features);
      } catch (error) {
        floorValidationIssues = error.issues ?? [error.message];
      }
      ignoredCounts = {};
    } else {
      ({ layers, ignoredCounts, floorReport, floorValidationIssues, sourceChecksum } = await loadSourceLayers(baseDirectory));
    }
    const report = inspectSourceLayers(layers, ignoredCounts, floorReport, floorValidationIssues, sourceChecksum);
    const { plan: _plan, ...publicReport } = report;
    console.log(JSON.stringify({ ...publicReport, ...(fixture ? { fixture: true } : {}) }));
    return;
  }

  const { layers, ignoredCounts, floorReport, floorValidationIssues, sourceChecksum } = await loadSourceLayers(baseDirectory);
  const dryReport = inspectSourceLayers(layers, ignoredCounts, floorReport, floorValidationIssues, sourceChecksum);
  if (!dryReport.readyForImport) {
    console.log(JSON.stringify({ ...dryReport, plan: undefined, status: "blocked" }));
    process.exitCode = 1;
    return;
  }
  const result = await importDataset({ sourceLayers: layers, preparedPlan: dryReport.plan, sourceChecksum, sourceName: "facility-source-layers", fixture, dryRun: false, rebuildPublished });
  if (result.noOp) {
    console.log(JSON.stringify({ status: "no-op", samePublishedSourceChecksum: true, sourceFeaturesByLayer: result.counts }));
    return;
  }
  console.log(JSON.stringify({ status: result.dryRun ? "fixture-rolled-back" : "published", ...result }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const rawMessage = typeof error?.message === "string" ? error.message : String(error ?? "unknown error");
    const safeMessage = rawMessage
      .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s@]+@[^\s/]+/giu, "[redacted connection URL]")
      .replace(/(password|passfile|user)=([^\s&]+)/giu, "$1=[redacted]");
    console.error(JSON.stringify({
      status: "failed",
      errorName: error?.name ?? typeof error,
      errorCode: error?.code ?? null,
      message: safeMessage,
      geometryErrors: error.geometryErrors ?? [],
      inputIssues: error.issues ?? [],
    }));
    process.exitCode = 1;
  });
}
