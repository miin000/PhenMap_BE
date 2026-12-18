const REQUIRED_COLUMNS = ["fid", "building_uid", "floor_no", "base_height", "top_height"];
const OPTIONAL_COLUMN = "footprint_uid";
const GEOJSON_COLUMNS = [...REQUIRED_COLUMNS, OPTIONAL_COLUMN];
const HEIGHT_PATTERN = /^-?\d+(?:\.\d+)?$/u;
const HEIGHT_EPSILON = 1e-9;

export class BuildingFloorsCsvError extends Error {
  constructor(issues) {
    super(`building_floors.csv validation failed: ${issues.join("; ")}`);
    this.name = "BuildingFloorsCsvError";
    this.issues = issues;
  }
}

function decodeUtf8(input) {
  if (typeof input === "string") return input.replace(/^\uFEFF/u, "");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(input).replace(/^\uFEFF/u, "");
  } catch {
    throw new BuildingFloorsCsvError(["file is not valid UTF-8."]);
  }
}

function parseCsvRecords(text) {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (afterQuote && char !== "," && char !== "\n" && char !== "\r" && char !== " " && char !== "\t") {
      throw new BuildingFloorsCsvError([`unexpected character after quoted field at character ${index + 1}.`]);
    }
    if (char === '"') {
      if (field.length !== 0) throw new BuildingFloorsCsvError([`unexpected quote in unquoted field at character ${index + 1}.`]);
      quoted = true;
      afterQuote = false;
    } else if (char === ",") {
      record.push(field.trim());
      field = "";
      afterQuote = false;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      record.push(field.trim());
      if (record.some((value) => value !== "")) records.push(record);
      record = [];
      field = "";
      afterQuote = false;
    } else if (!afterQuote) {
      field += char;
    }
  }
  if (quoted) throw new BuildingFloorsCsvError(["file ends inside a quoted field."]);
  record.push(field.trim());
  if (record.some((value) => value !== "")) records.push(record);
  return records;
}

function numberCell(raw, fieldName, fid, issues) {
  if (!HEIGHT_PATTERN.test(raw)) {
    issues.push(`fid=${fid}: ${fieldName} must be a finite decimal using a dot as decimal separator.`);
    return null;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    issues.push(`fid=${fid}: ${fieldName} must be finite.`);
    return null;
  }
  return value;
}

function almostEqual(left, right) {
  return Math.abs(left - right) <= HEIGHT_EPSILON;
}

export function parseAndValidateBuildingFloors(input, buildingFeatures) {
  const text = decodeUtf8(input);
  if (text.includes("\u0000")) throw new BuildingFloorsCsvError(["file contains NUL bytes."]);
  const records = parseCsvRecords(text);
  if (records.length === 0) throw new BuildingFloorsCsvError(["file is empty or has no header."]);

  const header = records[0];
  const validHeader = (header.length === REQUIRED_COLUMNS.length || header.length === REQUIRED_COLUMNS.length + 1) &&
    REQUIRED_COLUMNS.every((column, index) => header[index] === column) &&
    (header.length === REQUIRED_COLUMNS.length || header.at(-1) === OPTIONAL_COLUMN) &&
    new Set(header).size === header.length;
  if (!validHeader) {
    throw new BuildingFloorsCsvError([
      `header must be ${REQUIRED_COLUMNS.join(",")}, optionally followed by ${OPTIONAL_COLUMN}.`,
    ]);
  }

  const issues = [];
  const warnings = [];
  const buildingByUid = new Map();
  for (const feature of buildingFeatures) {
    const uid = feature?.properties?.uid;
    if (typeof uid === "string" && uid.trim()) buildingByUid.set(uid.trim(), feature);
  }

  const rows = [];
  const seenFids = new Set();
  for (const [recordIndex, record] of records.slice(1).entries()) {
    const line = recordIndex + 2;
    if (record.length !== header.length) {
      issues.push(`line ${line}: expected ${header.length} comma-separated fields, found ${record.length}.`);
      continue;
    }
    const row = Object.fromEntries(header.map((name, index) => [name, record[index]]));
    const fid = row.fid;
    if (!fid) issues.push(`line ${line}: fid is required.`);
    else if (seenFids.has(fid)) issues.push(`fid=${fid}: duplicate fid.`);
    else seenFids.add(fid);

    const buildingUid = row.building_uid;
    if (!buildingUid) issues.push(`fid=${fid || `line_${line}`}: building_uid is required.`);
    else if (!buildingByUid.has(buildingUid)) issues.push(`fid=${fid}: building_uid '${buildingUid}' does not exist in buildings.geojson.`);

    if (!/^\d+$/u.test(row.floor_no)) {
      issues.push(`fid=${fid}: floor_no must be an integer.`);
    }
    const floorNo = /^\d+$/u.test(row.floor_no) ? Number(row.floor_no) : null;
    if (floorNo !== null && (!Number.isSafeInteger(floorNo) || floorNo < 1)) {
      issues.push(`fid=${fid}: floor_no must be a positive integer.`);
    }
    const baseHeight = numberCell(row.base_height, "base_height", fid || `line_${line}`, issues);
    const topHeight = numberCell(row.top_height, "top_height", fid || `line_${line}`, issues);
    if (baseHeight !== null && topHeight !== null && topHeight <= baseHeight) {
      issues.push(`fid=${fid}: top_height must be greater than base_height.`);
    }

    const footprintUid = row.footprint_uid || null;
    if (footprintUid && !buildingByUid.has(footprintUid)) {
      issues.push(`fid=${fid}: footprint_uid '${footprintUid}' does not exist in buildings.geojson.`);
    }
    rows.push({ fid, buildingUid, floorNo, baseHeight, topHeight, footprintUid, line });
  }

  const rowsByBuilding = new Map();
  for (const row of rows) {
    if (!row.buildingUid || row.floorNo === null) continue;
    const group = rowsByBuilding.get(row.buildingUid) ?? [];
    group.push(row);
    rowsByBuilding.set(row.buildingUid, group);
  }
  for (const [buildingUid, buildingRows] of rowsByBuilding) {
    buildingRows.sort((a, b) => a.floorNo - b.floorNo);
    const seenFloorNos = new Set();
    for (const row of buildingRows) {
      if (seenFloorNos.has(row.floorNo)) issues.push(`building_uid=${buildingUid}: duplicate floor_no=${row.floorNo} (fid=${row.fid}).`);
      seenFloorNos.add(row.floorNo);
    }
    for (let index = 0; index < buildingRows.length; index += 1) {
      const row = buildingRows[index];
      const expectedFloor = index + 1;
      if (row.floorNo !== expectedFloor) issues.push(`building_uid=${buildingUid}: floor_no sequence must be 1..N; expected ${expectedFloor}, found ${row.floorNo} (fid=${row.fid}).`);
      if (index === 0 && row.floorNo === 1 && row.baseHeight !== null && !almostEqual(row.baseHeight, 0)) {
        issues.push(`building_uid=${buildingUid}: floor 1 must start at base_height 0 (fid=${row.fid}).`);
      }
      if (index > 0 && row.baseHeight !== null && buildingRows[index - 1].topHeight !== null &&
          !almostEqual(row.baseHeight, buildingRows[index - 1].topHeight)) {
        issues.push(`building_uid=${buildingUid}: floor ${row.floorNo} base_height must equal floor ${buildingRows[index - 1].floorNo} top_height (fid=${row.fid}).`);
      }
    }
  }

  const buildingUidsWithFloors = new Set(rowsByBuilding.keys());
  const explicitlyReferencedUids = new Set();
  const footprintRows = rows.filter((row) => row.footprintUid);
  for (const row of footprintRows) {
    explicitlyReferencedUids.add(row.footprintUid);
    if (buildingUidsWithFloors.has(row.footprintUid)) {
      warnings.push({
        kind: "footprint_uid_target_has_own_floors",
        fid: row.fid,
        building_uid: row.buildingUid,
        footprint_uid: row.footprintUid,
      });
    }
  }
  const footprintOnlyUids = [...explicitlyReferencedUids].filter((uid) => !buildingUidsWithFloors.has(uid)).sort();
  const buildingsWithoutFloors = buildingFeatures.flatMap((feature) => {
    const uid = feature?.properties?.uid;
    if (typeof uid !== "string" || !uid.trim() || buildingUidsWithFloors.has(uid.trim())) return [];
    return [{ uid: uid.trim(), code: feature.properties?.code ?? null, source_fid: String(feature.id ?? feature.properties?.fid ?? "") }];
  });

  const floorsByBuilding = [...rowsByBuilding].map(([uid, buildingRows]) => {
    const feature = buildingByUid.get(uid);
    return {
      building_uid: uid,
      code: feature?.properties?.code ?? null,
      floor_count: buildingRows.length,
      floor_nos: buildingRows.map((row) => row.floorNo),
    };
  }).sort((a, b) => String(a.code ?? a.building_uid).localeCompare(String(b.code ?? b.building_uid)));

  const heightWarnings = [];
  for (const feature of buildingFeatures) {
    const properties = feature?.properties ?? {};
    const uid = typeof properties.uid === "string" ? properties.uid.trim() : "";
    const buildingRows = rowsByBuilding.get(uid) ?? [];
    const oldFloorCount = Number(properties.num_floors);
    if (Number.isInteger(oldFloorCount) && oldFloorCount !== buildingRows.length) {
      heightWarnings.push({
        kind: "floor_count_differs_from_legacy_num_floors",
        building_uid: uid,
        code: properties.code ?? null,
        old_num_floors: oldFloorCount,
        source_floor_count: buildingRows.length,
      });
    }
    if (buildingRows.length === 0) continue;
    const oldHeight = Number(properties.height);
    const csvMaxTopHeight = Math.max(...buildingRows.map((row) => row.topHeight).filter(Number.isFinite));
    if (Number.isFinite(oldHeight) && Number.isFinite(csvMaxTopHeight) && !almostEqual(oldHeight, csvMaxTopHeight)) {
      heightWarnings.push({
        kind: "max_top_height_differs_from_legacy_height",
        building_uid: uid,
        code: properties.code ?? null,
        old_height_m: oldHeight,
        csv_max_top_height_m: csvMaxTopHeight,
      });
    }
  }

  return {
    rows: rows.map(({ fid, buildingUid, floorNo, baseHeight, topHeight, footprintUid }) => ({
      fid,
      buildingUid,
      floorNo,
      baseHeight,
      topHeight,
      footprintUid,
      effectiveFootprintUid: footprintUid ?? buildingUid,
    })),
    floorsByBuilding,
    buildingsWithoutFloors,
    footprintRows: footprintRows.map((row) => ({
      fid: row.fid,
      building_uid: row.buildingUid,
      floor_no: row.floorNo,
      footprint_uid: row.footprintUid,
    })),
    footprintOnlyUids,
    warnings,
    heightWarnings,
    totalFloorCount: rows.length,
    issues,
  };
}

export function parseAndValidateBuildingFloorsGeoJson(input, buildingFeatures) {
  const text = decodeUtf8(input);
  let collection;
  try {
    collection = JSON.parse(text);
  } catch {
    throw new BuildingFloorsCsvError(["building_floors.geojson must contain valid JSON."]);
  }
  if (collection?.type !== "FeatureCollection" || !Array.isArray(collection.features)) {
    throw new BuildingFloorsCsvError(["building_floors.geojson must be a GeoJSON FeatureCollection."]);
  }

  const sample = collection.features.slice(0, Math.min(10, collection.features.length));
  const looksLikeBuildingsLayer = sample.length > 0 && sample.every((feature) => {
    const properties = feature?.properties ?? {};
    const hasBuildingSignature = properties.uid != null && (
      properties.code != null || properties.num_floors != null || properties.height != null || properties.floor_height != null
    );
    return hasBuildingSignature && properties.building_uid == null && properties.floor_no == null;
  });
  if (looksLikeBuildingsLayer) {
    throw new BuildingFloorsCsvError([
      "Floor source appears to be the buildings layer (nguồn tầng có vẻ là layer buildings): building_uid and floor_no properties are missing.",
    ]);
  }

  const issues = [];
  const warnings = [];
  const records = [GEOJSON_COLUMNS.join(",")];
  for (const [index, feature] of collection.features.entries()) {
    if (feature?.type !== "Feature" || !feature.properties || typeof feature.properties !== "object" || Array.isArray(feature.properties)) {
      issues.push(`feature ${index + 1}: Feature properties must be an object.`);
      continue;
    }
    if (feature.geometry !== null) {
      warnings.push({
        kind: "floor_geometry_ignored",
        feature_index: index,
        fid: feature.properties.fid ?? null,
        geometry_type: feature.geometry?.type ?? null,
      });
    }
    for (const field of ["base_height", "top_height"]) {
      if (typeof feature.properties[field] !== "number") {
        warnings.push({
          kind: "numeric_property_is_not_json_number",
          fid: feature.properties.fid ?? null,
          field,
          actual_type: feature.properties[field] === null ? "null" : typeof feature.properties[field],
        });
      }
    }
    records.push(GEOJSON_COLUMNS.map((field) => {
      const value = feature.properties[field];
      if (value === undefined || value === null) return "";
      if (typeof value === "object") return "[invalid-object-value]";
      return String(value);
    }).map((value) => {
      if (!/[",\r\n]/u.test(value)) return value;
      return `"${value.replaceAll('"', '""')}"`;
    }).join(","));
  }

  if (issues.length > 0) throw new BuildingFloorsCsvError(issues);
  const report = parseAndValidateBuildingFloors(records.join("\n"), buildingFeatures);
  return { ...report, geojsonWarnings: warnings, sourceFeatureCount: collection.features.length };
}
