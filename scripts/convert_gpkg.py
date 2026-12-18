from __future__ import annotations

import json
import math
import sqlite3
import struct
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "research" / "phenikaa.gpkg"
DESTINATION = ROOT / "api" / "data" / "phenikaa.geojson"


def read_wkb(data: bytes, offset: int = 0) -> tuple[dict[str, Any], int]:
    byte_order = data[offset]
    endian = "<" if byte_order == 1 else ">"
    offset += 1
    raw_type = struct.unpack_from(f"{endian}I", data, offset)[0]
    offset += 4

    if raw_type >= 3000:
        geometry_type, dimensions = raw_type - 3000, 4
    elif raw_type >= 2000:
        geometry_type, dimensions = raw_type - 2000, 3
    elif raw_type >= 1000:
        geometry_type, dimensions = raw_type - 1000, 3
    else:
        geometry_type, dimensions = raw_type, 2

    def count() -> int:
        nonlocal offset
        value = struct.unpack_from(f"{endian}I", data, offset)[0]
        offset += 4
        return value

    def point() -> list[float]:
        nonlocal offset
        coords = struct.unpack_from(f"{endian}{'d' * dimensions}", data, offset)
        offset += 8 * dimensions
        return [coords[0], coords[1]]

    if geometry_type == 1:
        geometry = {"type": "Point", "coordinates": point()}
    elif geometry_type == 2:
        geometry = {"type": "LineString", "coordinates": [point() for _ in range(count())]}
    elif geometry_type == 3:
        rings = []
        for _ in range(count()):
            rings.append([point() for _ in range(count())])
        geometry = {"type": "Polygon", "coordinates": rings}
    elif geometry_type in (4, 5, 6, 7):
        names = {4: "MultiPoint", 5: "MultiLineString", 6: "MultiPolygon", 7: "GeometryCollection"}
        children = []
        for _ in range(count()):
            child, offset = read_wkb(data, offset)
            children.append(child)
        if geometry_type == 7:
            geometry = {"type": names[geometry_type], "geometries": children}
        else:
            geometry = {"type": names[geometry_type], "coordinates": [child["coordinates"] for child in children]}
    else:
        raise ValueError(f"Unsupported WKB geometry type: {raw_type}")

    return geometry, offset


def read_gpkg_geometry(blob: bytes) -> dict[str, Any] | None:
    if blob[:2] != b"GP":
        raise ValueError("Invalid GeoPackage geometry header")

    flags = blob[3]
    if flags & 0x10:
        return None

    envelope_code = (flags >> 1) & 0x07
    envelope_sizes = {0: 0, 1: 32, 2: 48, 3: 48, 4: 64}
    if envelope_code not in envelope_sizes:
        raise ValueError(f"Invalid GeoPackage envelope code: {envelope_code}")

    wkb_offset = 8 + envelope_sizes[envelope_code]
    geometry, _ = read_wkb(blob, wkb_offset)
    return geometry


def rounded(value: Any) -> Any:
    if isinstance(value, float):
        return round(value, 7) if math.isfinite(value) else None
    if isinstance(value, list):
        return [rounded(item) for item in value]
    return value


def convert() -> None:
    if not SOURCE.exists():
        raise FileNotFoundError(f"GeoPackage not found: {SOURCE}")

    connection = sqlite3.connect(SOURCE)
    connection.row_factory = sqlite3.Row
    features = []

    for layer in connection.execute(
        "SELECT table_name, column_name FROM gpkg_geometry_columns ORDER BY table_name"
    ):
        table = layer["table_name"]
        geometry_column = layer["column_name"]
        safe_table = table.replace('"', '""')
        safe_geometry_column = geometry_column.replace('"', '""')

        for row in connection.execute(f'SELECT * FROM "{safe_table}"'):
            source_geometry = row[geometry_column]
            geometry = read_gpkg_geometry(source_geometry) if source_geometry else None
            if geometry is None:
                continue

            properties = {
                key: value
                for key, value in dict(row).items()
                if key not in ("fid", geometry_column) and value is not None
            }
            properties["_layer"] = table
            features.append(
                {
                    "type": "Feature",
                    "id": row["fid"],
                    "geometry": rounded(geometry),
                    "properties": properties,
                }
            )

    connection.close()
    DESTINATION.parent.mkdir(parents=True, exist_ok=True)
    DESTINATION.write_text(
        json.dumps(
            {"type": "FeatureCollection", "features": features},
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ),
        encoding="utf-8",
    )
    print(f"Wrote {len(features)} features to {DESTINATION}")


if __name__ == "__main__":
    convert()
