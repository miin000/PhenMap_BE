import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRoomWorkbook } from './room-import-workbook.js';

describe('room import workbook staging', () => {
  it('reads the three specified sheets and matches the section 7 reconciliation totals', async () => {
    const workbookPath = path.resolve(import.meta.dirname, '../../../docs/Kiem_dem_phong_Phenikaa.xlsx');
    const result = await parseRoomWorkbook(await readFile(workbookPath));
    expect(result.counts).toEqual({ rooms: 296, LT: 178, HT: 7, CV: 111, groups: 47, reviews: 52 });
  });

  it('keeps joined room codes distinct and stores BP as a position note', async () => {
    const workbookPath = path.resolve(import.meta.dirname, '../../../docs/Kiem_dem_phong_Phenikaa.xlsx');
    const result = await parseRoomWorkbook(await readFile(workbookPath));
    const codes = result.rooms.filter((room) => room.building_code === 'A1' && room.floor_level === 1)
      .map((room) => room.room_code);
    expect(codes).toContain('103');
    expect(codes).toContain('104');
    expect(codes).not.toContain('103-104');
    expect(result.rooms.find((room) => room.building_code === 'A2' && room.room_code === '501')?.position_note)
      .toBe('Bên phải');
    expect(result.rooms.find((room) => room.building_code === 'A2' && room.room_code === '514')?.position_note)
      .toBeNull();
  });
});
