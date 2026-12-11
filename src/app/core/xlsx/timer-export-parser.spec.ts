import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cwd } from 'node:process';

import { Participant } from '../models/participant.interface';
import { buildProtocolRows } from '../protocol/protocol-builder';
import { parseTimerExport } from './timer-export-parser';
import { TIMER_EXPORT_NOTE_PREFIX } from './timer-export-parser.constant';
import {
  COMPACT_FINISH_ROWS,
  COMPACT_INCOMPLETE_ROWS,
  EXPECTED_FIRST_PARTICIPANT_14,
  EXPECTED_KOVSHOVA_PARTICIPANT,
  EXPECTED_PARTICIPANT_COUNT_14,
  EXPECTED_PARTICIPANT_COUNT_24,
  EXPECTED_SYNTHETIC_PARTICIPANTS,
  EXPECTED_TRAILING_PARTICIPANTS,
  HEADERLESS_ROWS,
  KOVSHOVA_INDEX,
  LAST_PARTICIPANT_NAME_24,
  OTHER_HEADER_ROWS,
  SYNTHETIC_EXPORT_ROWS,
  TRAILING_DATA_ROWS,
} from './timer-export-parser.mock';
import { readXlsxRows } from './xlsx-reader';
import { FIXTURE_14_FILE_NAME, FIXTURE_24_FILE_NAME, FIXTURES_DIR_FROM_ROOT } from './xlsx-reader.mock';
import { writeXlsxRows } from './xlsx-writer';

const FIXTURES_DIR = join(cwd(), FIXTURES_DIR_FROM_ROOT);

function parseFixture(fileName: string): Participant[] {
  return parseTimerExport(readXlsxRows(readFileSync(join(FIXTURES_DIR, fileName))));
}

describe('timer-export-parser', () => {
  it('parses real exports: counts, first participant, DNF single-lap runner, NOTE! block excluded', () => {
    const participants14 = parseFixture(FIXTURE_14_FILE_NAME);
    const participants24 = parseFixture(FIXTURE_24_FILE_NAME);

    expect(participants14).toHaveLength(EXPECTED_PARTICIPANT_COUNT_14);
    expect(participants14[0]).toEqual(EXPECTED_FIRST_PARTICIPANT_14);
    expect(participants24).toHaveLength(EXPECTED_PARTICIPANT_COUNT_24);
    expect(participants24[KOVSHOVA_INDEX]).toEqual(EXPECTED_KOVSHOVA_PARTICIPANT);
    expect(participants24[EXPECTED_PARTICIPANT_COUNT_24 - 1].fullName).toBe(LAST_PARTICIPANT_NAME_24);
    expect(participants14.some((participant) => participant.fullName.startsWith(TIMER_EXPORT_NOTE_PREFIX))).toBe(false);
    expect(participants24.some((participant) => participant.fullName.startsWith(TIMER_EXPORT_NOTE_PREFIX))).toBe(false);
  });

  it('handles synthetic tables: trimmed case-insensitive header, name re-cased, missing laps, empty-name stop, end of rows, no header', () => {
    expect(parseTimerExport(SYNTHETIC_EXPORT_ROWS)).toEqual(EXPECTED_SYNTHETIC_PARTICIPANTS);
    expect(parseTimerExport(TRAILING_DATA_ROWS)).toEqual(EXPECTED_TRAILING_PARTICIPANTS);
    expect(parseTimerExport(HEADERLESS_ROWS)).toEqual([]);
  });

  it('imports compact workbook finishes with one, two or no recorded laps into their distance columns', () => {
    const participants = parseTimerExport(readXlsxRows(writeXlsxRows(COMPACT_FINISH_ROWS)));
    const rows = buildProtocolRows(participants);

    expect(participants.map(({ lapsMs }) => lapsMs)).toEqual([[485000, 590331], [550000], [null, 1230000]]);
    expect(rows.map(({ distanceKm, time23, time5 }) => [distanceKm, time23, time5])).toEqual([
      [5, '8:05', '17:55,33'],
      [5, '', '20:30,00'],
      [2.3, '9:10', ''],
    ]);
  });

  it('does not infer a distance when the total is missing or the split is invalid', () => {
    const rows = buildProtocolRows(parseTimerExport(COMPACT_INCOMPLETE_ROWS));

    expect(rows.map(({ distanceKm }) => distanceKm)).toEqual([null, null, null]);
  });

  it('keeps legacy lap positions when the second header is not Total', () => {
    expect(parseTimerExport(OTHER_HEADER_ROWS).map(({ lapsMs }) => lapsMs)).toEqual([[425000, 650000]]);
  });
});
