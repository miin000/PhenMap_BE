import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';

export type StagedWorkbookRow = {
  row_kind: 'room' | 'group' | 'review';
  source_sheet: string;
  source_row: number;
  raw_line: string;
  building_code: string | null;
  floor_level: number | null;
  room_code: string | null;
  room_type: string | null;
  group_key: string | null;
  room_name: string | null;
  capacity: number | null;
  position_note: string | null;
  issue: string | null;
  is_inferred: boolean;
  parsed: Record<string, unknown>;
};

export type ParsedRoomWorkbook = {
  source_sha256: string;
  rooms: StagedWorkbookRow[];
  groups: StagedWorkbookRow[];
  reviews: StagedWorkbookRow[];
  counts: { rooms: number; LT: number; HT: number; CV: number; groups: number; reviews: number };
};

const REQUIRED_SHEETS = ['Tổng hợp phòng', 'Nhóm liền kề', 'Cần xác minh'] as const;

function cellText(row: ExcelJS.Row, column: number): string {
  return String(row.getCell(column).text ?? '').trim();
}

function optionalText(value: string): string | null {
  return value.length ? value : null;
}

function numeric(value: string): number | null {
  if (!value) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Expected a numeric Excel cell, got '${value}'.`);
  return parsed;
}

function truthy(value: string): boolean {
  return /^(1|true|yes|có|x|suy luận)$/i.test(value.trim());
}

function positionNote(value: string): string | null {
  if (!value) return null;
  if (/\bBP\b/i.test(value)) return 'Bên phải';
  return value;
}

function sourceRow(row: ExcelJS.Row): string {
  const values: unknown[] = [];
  row.eachCell({ includeEmpty: true }, (cell) => values.push(cell.value ?? null));
  return JSON.stringify(values);
}

function worksheet(workbook: ExcelJS.Workbook, name: string): ExcelJS.Worksheet {
  const sheet = workbook.getWorksheet(name);
  if (!sheet) throw new Error(`Workbook is missing required sheet '${name}'.`);
  return sheet;
}

export async function parseRoomWorkbook(buffer: Buffer): Promise<ParsedRoomWorkbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  const missing = REQUIRED_SHEETS.filter((name) => !workbook.getWorksheet(name));
  if (missing.length) throw new Error(`Workbook is missing required sheets: ${missing.join(', ')}.`);

  const groupsSheet = worksheet(workbook, 'Nhóm liền kề');
  const groupRows: StagedWorkbookRow[] = [];
  const groupDefinitions = new Map<string, {
    buildingCode: string;
    floorLevel: number;
    members: string[];
    positionNote: string | null;
    sourceNotation: string | null;
    issue: string | null;
  }>();

  groupsSheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const groupKey = cellText(row, 1);
    if (!groupKey) return;
    const buildingCode = cellText(row, 2).toUpperCase();
    const floorLevel = numeric(cellText(row, 3));
    const memberCodes = cellText(row, 4).split(',').map((code) => code.trim()).filter(Boolean);
    if (!buildingCode || floorLevel == null || memberCodes.length < 2) {
      throw new Error(`Invalid adjacency group at '${groupsSheet.name}' row ${rowNumber}.`);
    }
    const note = positionNote(cellText(row, 8));
    const issue = optionalText(cellText(row, 10));
    const sourceNotation = optionalText(cellText(row, 6));
    const definition = { buildingCode, floorLevel, members: memberCodes, positionNote: note, sourceNotation, issue };
    groupDefinitions.set(groupKey, definition);
    groupRows.push({
      row_kind: 'group', source_sheet: groupsSheet.name, source_row: rowNumber,
      raw_line: sourceRow(row), building_code: buildingCode, floor_level: floorLevel,
      room_code: null, room_type: optionalText(cellText(row, 7)), group_key: groupKey,
      room_name: null, capacity: null, position_note: note, issue,
      is_inferred: Boolean(issue),
      parsed: {
        group_key: groupKey, member_codes: memberCodes, source_notation: sourceNotation,
        notation: optionalText(cellText(row, 6)), kind: 'adjacent',
        group_type: optionalText(cellText(row, 7)), position_note: note,
        listed_room_count: numeric(cellText(row, 5)), original_source: optionalText(cellText(row, 9)),
      },
    });
  });

  const roomsSheet = worksheet(workbook, 'Tổng hợp phòng');
  const rooms: StagedWorkbookRow[] = [];
  const roomCodesByType = new Map<string, number>();
  roomsSheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const buildingCode = cellText(row, 1).toUpperCase();
    const floorLevel = numeric(cellText(row, 2));
    const roomCode = cellText(row, 3);
    if (!buildingCode && !roomCode) return;
    if (!buildingCode || floorLevel == null || !roomCode) {
      throw new Error(`Invalid room row at '${roomsSheet.name}' row ${rowNumber}.`);
    }
    const roomType = cellText(row, 4).toUpperCase();
    if (!['LT', 'HT', 'CV', 'PM'].includes(roomType)) {
      throw new Error(`Unknown room type '${roomType}' at '${roomsSheet.name}' row ${rowNumber}.`);
    }
    const groupKey = optionalText(cellText(row, 6));
    const group = groupKey ? groupDefinitions.get(groupKey) : undefined;
    const explicitPosition = cellText(row, 10);
    const note = positionNote(explicitPosition) ?? group?.positionNote ?? null;
    const issue = optionalText(cellText(row, 14));
    const inferred = truthy(cellText(row, 12));
    roomCodesByType.set(roomType, (roomCodesByType.get(roomType) ?? 0) + 1);
    rooms.push({
      row_kind: 'room', source_sheet: roomsSheet.name, source_row: rowNumber,
      raw_line: sourceRow(row), building_code: buildingCode, floor_level: floorLevel,
      room_code: roomCode, room_type: roomType, group_key: groupKey,
      room_name: optionalText(cellText(row, 5)) ?? roomCode,
      capacity: numeric(cellText(row, 9)), position_note: note, issue,
      is_inferred: inferred,
      parsed: {
        room_code: roomCode, room_type: roomType,
        room_name: optionalText(cellText(row, 5)) ?? roomCode,
        capacity: numeric(cellText(row, 9)), group_key: groupKey,
        template_suggestion: optionalText(cellText(row, 8)),
        group_size: numeric(cellText(row, 7)), position_note: note,
        source_line: optionalText(cellText(row, 11)), inferred,
        source_status: optionalText(cellText(row, 13)), warning: issue,
        bp_is_position_note: /\bBP\b/i.test(`${explicitPosition} ${group?.positionNote ?? ''}`),
      },
    });
  });

  const reviewSheet = worksheet(workbook, 'Cần xác minh');
  const reviews: StagedWorkbookRow[] = [];
  reviewSheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const sequence = numeric(cellText(row, 1));
    if (sequence == null) return;
    const issue = optionalText(cellText(row, 5));
    reviews.push({
      row_kind: 'review', source_sheet: reviewSheet.name, source_row: rowNumber,
      raw_line: sourceRow(row), building_code: optionalText(cellText(row, 2))?.toUpperCase() ?? null,
      floor_level: numeric(cellText(row, 3)), room_code: null, room_type: null,
      group_key: null, room_name: null, capacity: null, position_note: null,
      issue, is_inferred: true,
      parsed: {
        sequence, source_line: optionalText(cellText(row, 4)), issue,
        temporary_interpretation: optionalText(cellText(row, 6)),
        reviewed_result: optionalText(cellText(row, 7)),
      },
    });
  });

  const counts = {
    rooms: rooms.length,
    LT: roomCodesByType.get('LT') ?? 0,
    HT: roomCodesByType.get('HT') ?? 0,
    CV: roomCodesByType.get('CV') ?? 0,
    groups: groupRows.length,
    reviews: reviews.length,
  };
  const expected = { rooms: 296, LT: 178, HT: 7, CV: 111, groups: 47, reviews: 52 };
  if (JSON.stringify(counts) !== JSON.stringify(expected)) {
    throw new Error(`Workbook counts do not match section 7: ${JSON.stringify(counts)}.`);
  }

  return {
    source_sha256: createHash('sha256').update(buffer).digest('hex'),
    rooms, groups: groupRows, reviews, counts,
  };
}
