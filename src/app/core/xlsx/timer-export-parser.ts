import { GenderConfidence, GenderSource } from '../models/gender.enum';
import { type Participant } from '../models/participant.interface';
import { parseDuration } from '../time/duration';
import { normalizeFullNameCase } from './full-name-case';
import {
  COMPACT_LAP_COLUMN_INDEX,
  COMPACT_LAP_HEADER_CELL,
  COMPACT_TOTAL_HEADER_CELL,
  FIRST_PARTICIPANT_ID,
  LAP_COLUMN_INDEXES,
  NAME_COLUMN_INDEX,
  TIMER_EXPORT_HEADER_CELL,
  TIMER_EXPORT_NOTE_PREFIX,
  TOTAL_COLUMN_INDEX,
} from './timer-export-parser.constant';

export function parseTimerExport(rows: string[][]): Participant[] {
  const headerIndex = rows.findIndex((row) => cellAt(row, NAME_COLUMN_INDEX).toLowerCase() === TIMER_EXPORT_HEADER_CELL);

  if (headerIndex === -1) {
    return [];
  }

  const header = rows[headerIndex];
  const compact =
    cellAt(header, TOTAL_COLUMN_INDEX).toLowerCase() === COMPACT_TOTAL_HEADER_CELL &&
    cellAt(header, COMPACT_LAP_COLUMN_INDEX).toLowerCase() === COMPACT_LAP_HEADER_CELL;
  const participants: Participant[] = [];

  for (const row of rows.slice(headerIndex + 1)) {
    const fullName = cellAt(row, NAME_COLUMN_INDEX);

    if (fullName === '' || fullName.startsWith(TIMER_EXPORT_NOTE_PREFIX)) {
      break;
    }

    participants.push(
      buildParticipant(row, { fullName: normalizeFullNameCase(fullName), id: participants.length + FIRST_PARTICIPANT_ID, compact }),
    );
  }

  return participants;
}

function buildParticipant(row: string[], { fullName, id, compact }: { fullName: string; id: number; compact: boolean }): Participant {
  const totalMs = parseDuration(cellAt(row, TOTAL_COLUMN_INDEX));

  return {
    id,
    fullName,
    totalMs,
    lapsMs: compact ? readCompactLapsMs(row, totalMs) : readLapsMs(row),
    gender: null,
    genderConfidence: GenderConfidence.unknown,
    genderSource: GenderSource.unknown,
    note: '',
    club: '',
  };
}

function readCompactLapsMs(row: string[], totalMs: number | null): (number | null)[] {
  if (totalMs === null) {
    return [];
  }

  const firstLap = cellAt(row, COMPACT_LAP_COLUMN_INDEX);

  if (firstLap === '') {
    return [null, totalMs];
  }

  const firstLapMs = parseDuration(firstLap);

  if (firstLapMs === null || firstLapMs > totalMs) {
    return [];
  }

  return firstLapMs === totalMs ? [firstLapMs] : [firstLapMs, totalMs - firstLapMs];
}

/** Laps with trailing nulls removed: missing Lap 2 → single-lap runner, both missing → empty array. */
function readLapsMs(row: string[]): (number | null)[] {
  const lapsMs = LAP_COLUMN_INDEXES.map((column) => parseDuration(cellAt(row, column)));

  while (lapsMs.length > 0 && lapsMs[lapsMs.length - 1] === null) {
    lapsMs.pop();
  }

  return lapsMs;
}

function cellAt(row: string[], index: number): string {
  return (row[index] ?? '').trim();
}
