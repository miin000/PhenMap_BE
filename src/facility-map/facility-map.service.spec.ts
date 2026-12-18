import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { FacilityMapService } from './facility-map.service.js';

function createService(query = vi.fn()) {
  const db = { query } as never;
  const cache = { get: vi.fn().mockResolvedValue(undefined), set: vi.fn().mockResolvedValue(undefined) } as never;
  return { service: new FacilityMapService(db, cache), query, cache };
}

describe('FacilityMapService', () => {
  it('rejects invalid bbox before opening a database request', async () => {
    const { service, query } = createService();
    await expect(service.getBuildings({ bbox: '10,20,5,30' })).rejects.toBeInstanceOf(BadRequestException);
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects limits outside the public API range', async () => {
    const { service, query } = createService();
    await expect(service.getFacilities({ limit: '201' })).rejects.toBeInstanceOf(BadRequestException);
    expect(query).not.toHaveBeenCalled();
  });

  it('returns 503 when the database has no published dataset', async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 0, rows: [] });
    const { service } = createService(query);
    await expect(service.getMeta()).rejects.toMatchObject({
      constructor: ServiceUnavailableException,
      response: { code: 'DATASET_UNAVAILABLE' },
    });
  });

  it('reports database authentication failures with a distinct readiness code', async () => {
    const failure = Object.assign(new Error('sensitive server message'), { code: '28P01' });
    const { service } = createService(vi.fn().mockRejectedValue(failure));
    await expect(service.getReadiness()).rejects.toMatchObject({
      response: { code: 'DATABASE_AUTHENTICATION_FAILED' },
    });
  });

  it('marks readiness when a transient timeout recovers on retry', async () => {
    const oldRetryDelays = process.env.FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS;
    process.env.FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS = '0';
    const version = { id: 'a2edb04d-16bd-4e6f-94d7-5eb2e084f24a', published_at: '2026-12-10T00:00:00Z' };
    const query = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
      .mockResolvedValueOnce({ rowCount: 1, rows: [version] });
    const { service } = createService(query);
    try {
      await expect(service.getReadiness()).resolves.toMatchObject({
        status: 'ready', dataset_published: true, recovered_from_cold_start: true,
      });
    } finally {
      if (oldRetryDelays === undefined) delete process.env.FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS;
      else process.env.FACILITY_ACTIVE_DATASET_RETRY_DELAYS_MS = oldRetryDelays;
    }
  });

  it('returns active dataset metadata and versioned Martin templates', async () => {
    const version = { id: 'a2edb04d-16bd-4e6f-94d7-5eb2e084f24a', published_at: '2026-12-10T00:00:00Z' };
    const query = vi.fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [version] })
      .mockResolvedValueOnce({ rows: [{ bounds: [105, 20, 106, 21], center: [105.5, 20.5] }] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [version] })
      .mockResolvedValueOnce({ rows: [
        { id: 'buildings', count: 3, synthetic: false },
        { id: 'floors', count: 30, min_floor: 1, max_floor: 30, synthetic: true },
        { id: 'spaces', count: 4, min_floor: 1, max_floor: 2, synthetic: true },
        { id: 'parking_lots', count: 1, synthetic: false },
        { id: 'gates', count: 2, synthetic: true },
        { id: 'rooms', count: 0, min_floor: null, max_floor: null, synthetic: false },
      ] });
    const { service } = createService(query);
    expect(await service.getMeta()).toMatchObject({ dataset_version: version.id, campus: { bounds: [105, 20, 106, 21] } });
    const layers = await service.getLayers();
    expect(layers[0]).toMatchObject({ id: 'buildings', feature_count: 3, tile_url: `http://localhost:3001/api/v1/tiles/buildings/${version.id}/{z}/{x}/{y}.pbf` });
    expect(layers.find((layer) => layer.id === 'gates')).toMatchObject({ id: 'gates', feature_count: 2, tile_url: `http://localhost:3001/api/v1/tiles/gates/${version.id}/{z}/{x}/{y}.pbf` });
    expect(layers.at(-1)).toMatchObject({ id: 'rooms', feature_count: 0, tile_url: `http://localhost:3001/api/v1/tiles/rooms/${version.id}/{z}/{x}/{y}.pbf` });
  });

  it('includes versioned 2.5D raster templates in map config', async () => {
    const version = { id: 'a2edb04d-16bd-4e6f-94d7-5eb2e084f24a', published_at: '2026-12-10T00:00:00Z' };
    const query = vi.fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [version] })
      .mockResolvedValueOnce({ rows: [{
        id: 'buildings', count: 3, synthetic: false,
      }, { id: 'floors', count: 30, min_floor: 1, max_floor: 30, synthetic: false },
      { id: 'spaces', count: 30, min_floor: 1, max_floor: 30, synthetic: true },
      { id: 'parking_lots', count: 1, synthetic: false }, { id: 'gates', count: 2, synthetic: true },
      { id: 'rooms', count: 0, min_floor: null, max_floor: null, synthetic: false }] })
      .mockResolvedValueOnce({ rows: [{
        id: 'raster-set', azimuth_deg: 90, elevation_deg: 45, resolution_m: 0.25,
        minzoom: 14, maxzoom: 21, storage_prefix: `${version.id}/090`, bounds: [105, 20, 106, 21],
      }] });
    const { service } = createService(query);
    await expect(service.getMapConfig()).resolves.toMatchObject({
      dataset_version: version.id,
      tiles: { buildings: `http://localhost:3001/api/v1/tiles/buildings/${version.id}/{z}/{x}/{y}.pbf` },
      tileset25d: [{ azimuth_deg: 90, elevation_deg: 45, tile_url: `http://localhost:9000/tiles25d/${version.id}/090/{z}/{x}/{y}.png` }],
    });
  });

  it('serves immutable tiles by a public layer and historical dataset version', async () => {
    const version = 'a2edb04d-16bd-4e6f-94d7-5eb2e084f24a';
    const tile = Buffer.from([0x1a, 0x00]);
    const query = vi.fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ status: 'retired' }] })
    const fetchMock = vi.fn().mockResolvedValue(new Response(tile));
    vi.stubGlobal('fetch', fetchMock);
    const { service } = createService(query);
    try {
      await expect(service.getVersionedTile('buildings', version, '14', '4820', '6150')).resolves.toEqual(tile);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0]?.[0]).toContain("status IN ('published','retired')");
      expect(query.mock.calls[0]?.[1]).toEqual([version]);
      expect(fetchMock).toHaveBeenCalledWith(
        `http://localhost:3002/buildings/14/4820/6150?dataset_version=${version}`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects invalid XYZ coordinates before querying the database', async () => {
    const { service, query } = createService();
    await expect(service.getVersionedTile('buildings', 'a2edb04d-16bd-4e6f-94d7-5eb2e084f24a', '3', '8', '0'))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(query).not.toHaveBeenCalled();
  });

  it('returns building features with stable IDs and without dataset version properties', async () => {
    const id = 'a2edb04d-16bd-4e6f-94d7-5eb2e084f24a';
    const query = vi.fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'published', published_at: '2026-12-10T00:00:00Z' }] })
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({ rows: [{ id, geom: { type: 'MultiPolygon', coordinates: [] }, properties: { id, campus_id: 'campus-id', code: 'A9' } }] });
    const { service } = createService(query);
    const result = await service.getBuildings({ limit: '50' });
    expect(result.features[0]).toMatchObject({ id, type: 'Feature', properties: { id, campus_id: 'campus-id', code: 'A9' } });
    expect(result.features[0]?.properties).not.toHaveProperty('dataset_version');
    expect(query.mock.calls[1]?.[0]).toContain('JOIN facility.building e ON e.id=v.building_id');
    expect(query.mock.calls[2]?.[0]).toContain('dataset_version_id=$1');
  });

  it('caches a facility detail by stable entity UUID', async () => {
    const id = 'a2edb04d-16bd-4e6f-94d7-5eb2e084f24a';
    const query = vi.fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'published', published_at: '2026-12-10T00:00:00Z' }] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ id, geom: { type: 'Point', coordinates: [0, 0] }, properties: { id, kind: 'gate', is_synthetic: true } }] });
    const { service, cache } = createService(query);
    expect(await service.getFacility(id)).toMatchObject({ id, properties: { kind: 'gate', is_synthetic: true } });
    expect(cache.set).toHaveBeenCalledWith(`facility-detail:published:${id}`, expect.any(Object), 60_000);
  });
});
