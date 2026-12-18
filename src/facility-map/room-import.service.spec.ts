import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { RoomImportService } from './room-import.service.js';

const actor = { sub: 'import-admin', permissions: ['import.confirm'], role: 'Admin' };
const workbookPath = path.resolve(import.meta.dirname, '../../../docs/Kiem_dem_phong_Phenikaa.xlsx');

describe('RoomImportService workbook staging', () => {
  it('stages room, group and review rows in one transaction and deduplicates identical uploads', async () => {
    const inserts: unknown[][] = [];
    const query = vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('SELECT id,status FROM facility.room_import_batch')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO facility.room_import_row')) inserts.push(values);
      return { rows: [], rowCount: 1 };
    });
    const db = { connect: async () => ({ query, release() {} }) } as unknown as Pool;
    const service = new RoomImportService(db);
    const buffer = await readFile(workbookPath);
    const staged = await service.importWorkbook('Kiem_dem_phong_Phenikaa.xlsx', buffer, actor);

    expect(staged.duplicate_upload).toBe(false);
    expect(staged.counts).toEqual({ rooms: 296, LT: 178, HT: 7, CV: 111, groups: 47, reviews: 52 });
    expect(inserts).toHaveLength(395);
    expect(inserts.filter((row) => row[1] === 'room')).toHaveLength(296);
    expect(inserts.filter((row) => row[1] === 'group')).toHaveLength(47);
    expect(inserts.filter((row) => row[1] === 'review')).toHaveLength(52);
    expect(query).toHaveBeenCalledWith('BEGIN');
    expect(query).toHaveBeenCalledWith('COMMIT');

    const duplicateQuery = vi.fn(async (sql: string) => sql.includes('SELECT id,status FROM facility.room_import_batch')
      ? { rows: [{ id: 'already-imported', status: 'staging' }], rowCount: 1 }
      : { rows: [], rowCount: 1 });
    const duplicateDb = { connect: async () => ({ query: duplicateQuery, release() {} }) } as unknown as Pool;
    const duplicate = await new RoomImportService(duplicateDb).importWorkbook(
      'Kiem_dem_phong_Phenikaa.xlsx', buffer, actor,
    );
    expect(duplicate).toMatchObject({ batch_id: 'already-imported', duplicate_upload: true });
    expect(duplicateQuery).toHaveBeenCalledWith('COMMIT');
    expect(duplicateQuery).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO facility.room_import_row'), expect.anything());
  });
});
