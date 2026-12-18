import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { LayoutAssetInput, LayoutRoomInput } from './floor-layout.service.js';
import { FloorLayoutService } from './floor-layout.service.js';

const boundary = [
  { x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }, { x: 0, y: 0 },
];
const roomTypes = new Map([
  ['LT', { code: 'LT', name: 'Lớp thường', color: '#8eb69a', fixed_depth: false, width_resizable: false, min_width_m: null, max_width_m: null, has_capacity: true }],
  ['HT', { code: 'HT', name: 'Hội trường', color: '#d9ad66', fixed_depth: true, width_resizable: true, min_width_m: 2, max_width_m: 6, has_capacity: true }],
]);
const baseContext = {
  floor_id: '00000000-0000-4000-8000-000000000001', building_id: '00000000-0000-4000-8000-000000000002',
  building_code: 'A2', floor_level: 1, floor_name: 'Tầng 1', rotation_deg: 0, footprint: null,
  boundary, floor_inside_footprint: true, room_depth_m: 6, move_axis: 'both', grid_m: 0.5,
  snap_threshold_px: 8, min_room_gap_m: 0, allow_shared_wall: true, room_types: roomTypes,
  rooms: [], layout_version: 0, dataset_version_id: '00000000-0000-4000-8000-000000000003',
};
const uuidA = '00000000-0000-4000-8000-000000000010';
const uuidB = '00000000-0000-4000-8000-000000000011';

function room(values: Partial<LayoutRoomInput> = {}): LayoutRoomInput {
  return {
    room_id: uuidA, code: 'TEST-1', room_type: 'LT', name: 'Test', capacity: null,
    position_note: null, state: 'placed', is_new: true, x: 2, y: 2, width_m: 4, depth_m: 6,
    ...values,
  };
}

async function validate(rooms: LayoutRoomInput[], context = baseContext) {
  const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  const service = new FloorLayoutService({ query } as unknown as Pool, {} as never);
  const method = (service as unknown as {
    validateSnapshot: (client: Pool, floorId: string, snapshot: LayoutRoomInput[], ctx: unknown) => Promise<{ rule: string; code: string }[]>;
  }).validateSnapshot.bind(service);
  return method({ query } as unknown as Pool, context.floor_id, rooms, context);
}

describe('FloorLayoutService server validation', () => {
  it('rechecks R1 floor containment', async () => {
    expect((await validate([room({ x: 39 })])).some((issue) => issue.code === 'ROOM_OUTSIDE_FLOOR')).toBe(true);
  });

  it('rechecks R2 fixed room depth', async () => {
    expect((await validate([room({ room_type: 'HT', depth_m: 5 })])).some((issue) => issue.code === 'ROOM_DEPTH_FIXED')).toBe(true);
  });

  it('rechecks R3 allowed movement axes', async () => {
    const original = room({ state: 'placed', is_new: false });
    const context = { ...baseContext, move_axis: 'x' as const, rooms: [original] };
    const changed = { ...original, y: 2.5 };
    expect((await validate([changed], context)).some((issue) => issue.code === 'ROOM_MOVE_AXIS')).toBe(true);
  });

  it('rechecks R4 width resize policy and limits', async () => {
    const original = room({ state: 'placed', is_new: false });
    const context = { ...baseContext, rooms: [original] };
    expect((await validate([{ ...original, width_m: 5 }], context)).some((issue) => issue.code === 'ROOM_WIDTH_LOCKED')).toBe(true);
  });

  it('rechecks R5 overlap while accepting a shared wall', async () => {
    const left = room({ room_id: uuidA, code: 'LEFT', x: 0, y: 0 });
    const touching = room({ room_id: uuidB, code: 'RIGHT', x: 4, y: 0 });
    expect((await validate([left, touching])).some((issue) => issue.code === 'ROOMS_OVERLAP')).toBe(false);
    expect((await validate([left, { ...touching, x: 3.5 }])).some((issue) => issue.code === 'ROOMS_OVERLAP')).toBe(true);
  });

  it('rechecks R6 grid and edge alignment', async () => {
    expect((await validate([room({ x: 1.2 })])).some((issue) => issue.code === 'ROOM_SNAP_ALIGNMENT')).toBe(true);
  });

  it('rechecks R11 floor containment inside the building footprint', async () => {
    expect((await validate([room()], { ...baseContext, floor_inside_footprint: false }))
      .some((issue) => issue.code === 'FLOOR_OUTSIDE_BUILDING')).toBe(true);
  });

  it('rechecks asset collisions on the server before publishing a layout', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM facility.asset a')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM facility.asset_type ORDER BY')) {
        return {
          rows: [{
            code: 'DESK_1', default_width_m: 2, default_depth_m: 1,
            min_width_m: null, max_width_m: null, min_depth_m: null, max_depth_m: null,
            resizable: false, rotatable: false,
          }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM facility.app_parameter')) {
        return { rows: [{ key: 'layout.asset_overlap_matrix', value: {} }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const service = new FloorLayoutService({ query } as unknown as Pool, {} as never);
    const method = (service as unknown as {
      validateAssetSnapshot: (
        client: Pool, floorId: string, assets: LayoutAssetInput[],
        rooms: LayoutRoomInput[], context: typeof baseContext,
      ) => Promise<{ code: string }[]>;
    }).validateAssetSnapshot.bind(service);
    const assets: LayoutAssetInput[] = [
      { asset_id: uuidA, room_id: uuidB, asset_type: 'DESK_1', state: 'placed', x: 1, y: 1, width_m: 2, depth_m: 1, rotation_deg: 0, quantity: 1, z_order: 0, is_new: true },
      { asset_id: '00000000-0000-4000-8000-000000000012', room_id: uuidB, asset_type: 'DESK_1', state: 'placed', x: 1, y: 1, width_m: 2, depth_m: 1, rotation_deg: 0, quantity: 1, z_order: 1, is_new: true },
    ];
    const issues = await method(
      { query } as unknown as Pool, baseContext.floor_id, assets,
      [room({ room_id: uuidB })], baseContext,
    );
    expect(issues.some((issue) => issue.code === 'ASSET_COLLISION')).toBe(true);
  });
});
