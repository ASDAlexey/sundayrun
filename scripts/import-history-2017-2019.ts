/**
 * One-off: imports the organisers' pre-archive history into data/sundayrun.db through the production
 * `applyEventsToDb` write path — 101 Sunday races (the organisers' №1–116, 05.03.2017 → 21.07.2019, 800
 * finishers and non-finishers): everything the archive did not have before it started at №117 (28.07.2019).
 * Source: `scripts/history-2017-2019.csv`, an export of the organisers' Google sheet cut to those races
 * (columns: № забега; Дата DD/MM/YYYY; Фамилия Имя; 2.3 км; 5 км; 10 км; 400 м; Клуб; Примечание).
 *
 * What the script decides itself, the way the /preview form would: the name order against the archive
 * (`withResolvedNameOrder`) and the gender — the archive's rollup first, then the name dictionary
 * (`inferGender`); an unresolvable name aborts the run. Places, event aggregates, the athletes rollup and
 * the positional numbers are computed by the write. Auto notes are replayed race by race against the
 * history of the earlier races: the write keeps the stored notes of pre-2024 events verbatim
 * (AUTO_NOTES_BASELINE_ISO), so the notes it stores are the ones built here. DNF/DSQ follow the archive
 * convention: the label in `time5`, no time, no distance, no place. A 400 m time (the 'двоеборье' rows)
 * has no column of its own in the archive and stays in the sheet's note. A name the sheet spells
 * differently from the archive is mapped to the archived spelling (NAME_FIXES), so the row joins the
 * athlete's record instead of cloning it.
 *
 * Idempotent: a re-run replaces the same slugs; races already in the archive are skipped and reported.
 * Dry run (everything but the write): bun scripts/import-history-2017-2019.ts --dry-run
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';

import { normalizeAthleteKey } from '../src/app/core/history/athlete-key';
import { applyEventToHistory } from '../src/app/core/history/athletes-rollup';
import { FIVE_KM_DISTANCE_KM } from '../src/app/core/history/distance.constant';
import { buildEventAutoNotes } from '../src/app/core/history/event-auto-notes';
import { mergeAutoNote } from '../src/app/core/history/note-merge';
import { NOTE_SEPARATOR } from '../src/app/core/history/notes-builder.constant';
import { type AutoNoteInput } from '../src/app/core/history/notes-builder.interface';
import { withResolvedNameOrder } from '../src/app/core/history/name-order';
import { type AthletesHistory } from '../src/app/core/models/athletes-history.type';
import { GenderConfidence, GenderSource, type GenderType } from '../src/app/core/models/gender.enum';
import { type Participant } from '../src/app/core/models/participant.interface';
import { type ProtocolRow } from '../src/app/core/models/protocol-row.interface';
import { inferGender } from '../src/app/core/gender/gender-inference';
import { toEventResults } from '../src/app/core/github/results-file';
import { buildProtocolRows, orderProtocolParticipants } from '../src/app/core/protocol/protocol-builder';
import { applyEventsToDb } from '../src/app/core/sqlite/protocol-db-write';
import { type ProtocolDbEventUpdate } from '../src/app/core/sqlite/protocol-db-write.interface';
import { SQLITE_WASM_NODE_PATH } from '../src/app/core/sqlite/sqlite-loader-node.constant';
import { parseDuration } from '../src/app/core/time/duration';
import { normalizeFullNameCase } from '../src/app/core/xlsx/full-name-case';

const DB_PATH = 'data/sundayrun.db';
const CSV_PATH = 'scripts/history-2017-2019.csv';
const WASM_CWD_PATH = 'sqlite3.wasm';
const DRY_RUN = process.argv.includes('--dry-run');

/** Every event in the archive is the same club run in the same park under the same chairman. */
const EVENT_META = { city: 'г. Таганрог', park: 'ПКиО им. Горького', clubName: 'КЛБ «Легенда»', chairman: 'В.С. Хахуцкий' } as const;
const SHEET_HEADER = ['№ забега', 'Дата', 'Фамилия Имя', '2.3 км', '5 км', '10 км', '400 м', 'Клуб', 'Примечание'];
const STATUS_LABELS: ReadonlySet<string> = new Set(['DNF', 'DSQ']);
const DOUBLE_EVENT_NOTE = 'двоеборье';
const DNF_DISTANCE_KM = 0;
const SUNDAY = 0;
const FIRST_PARTICIPANT_ID = 1;
const SHEET_DATE_PATTERN = /^(\d{2})\/(\d{2})\/(\d{4})$/;

/** Sheet spellings the archive spells differently; the archived spelling is the athlete's key. */
const NAME_FIXES: ReadonlyMap<string, string> = new Map([['Соколянская Ярослава', 'Соколянская Ярославна']]);

interface ArchiveRow {
  slug: string;
  full_name: string;
  total_ms: number | null;
  distance_km: number | null;
  gender: string | null;
}

interface SheetEntry {
  line: number;
  raceNumber: string;
  dateIso: string;
  fullName: string;
  time23: string;
  time5: string;
  club: string;
  note: string;
  has400m: boolean;
}

interface Archive {
  slugs: Set<string>;
  firstDate: string;
  history: AthletesHistory;
}

type GenderSourceKind = 'history' | 'dictionary' | 'heuristic' | 'unresolved';

interface ResolvedGender {
  participant: Participant;
  source: GenderSourceKind;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') {
        index += 1;
      }

      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function cell(cells: string[], index: number): string {
  return (cells[index] ?? '').trim();
}

/** 'DD/MM/YYYY' of the sheet → 'YYYY-MM-DD'; refuses a non-Sunday date. */
function toIsoDate(cell: string, line: number): string {
  const match = SHEET_DATE_PATTERN.exec(cell);

  if (match === null) {
    throw new Error(`line ${line}: unexpected date '${cell}'`);
  }

  const [, day, month, year] = match;
  const dateIso = `${year}-${month}-${day}`;

  if (new Date(`${dateIso}T12:00:00Z`).getUTCDay() !== SUNDAY) {
    throw new Error(`line ${line}: ${dateIso} is not a Sunday`);
  }

  return dateIso;
}

function asGender(value: string | null): GenderType | null {
  return value === 'M' || value === 'F' ? value : null;
}

/** The slugs already in the archive and its athletes rollup, replayed from the stored results like backfill-notes.ts. */
function readArchive(): Archive {
  const db = new Database(DB_PATH, { readonly: true });
  const slugs = new Set(
    db
      .query<{ slug: string }, []>('SELECT slug FROM events')
      .all()
      .map((row) => row.slug),
  );
  const firstDate = db.query<{ first: string }, []>('SELECT MIN(date_iso) AS first FROM events').get()?.first ?? '';
  const rows = db.query<ArchiveRow, []>('SELECT slug, full_name, total_ms, distance_km, gender FROM results ORDER BY slug, idx').all();

  db.close();

  const bySlug = new Map<string, ArchiveRow[]>();

  for (const row of rows) {
    bySlug.set(row.slug, [...(bySlug.get(row.slug) ?? []), row]);
  }

  let history: AthletesHistory = {};

  for (const [slug, eventRows] of bySlug) {
    history = applyEventToHistory(history, {
      event: { slug, dateIso: slug },
      results: eventRows.map((row) => ({
        fullName: row.full_name,
        gender: asGender(row.gender),
        timeMs: row.total_ms,
        distanceKm: row.distance_km ?? DNF_DISTANCE_KM,
      })),
    });
  }

  return { slugs, firstDate, history };
}

function readSheetEntries(text: string): SheetEntry[] {
  const rows = parseCsv(text.replace(/^\uFEFF/, ''));
  const header = rows[0];

  if (
    header === undefined ||
    header
      .slice(0, SHEET_HEADER.length)
      .map((name) => name.trim())
      .join('|') !== SHEET_HEADER.join('|')
  ) {
    throw new Error(`${CSV_PATH}: unexpected header '${header?.join(',')}' — expected '${SHEET_HEADER.join(',')}'`);
  }

  return rows
    .slice(1)
    .filter((cells) => cells.some((value) => value.trim() !== ''))
    .map((cells, index) => {
      const line = index + 2;
      const time10 = cell(cells, 5);

      if (time10 !== '') {
        throw new Error(`line ${line}: a 10 km time has no place in the archive (${cell(cells, 2)}: ${time10})`);
      }

      return {
        line,
        raceNumber: cell(cells, 0),
        dateIso: toIsoDate(cell(cells, 1), line),
        fullName: NAME_FIXES.get(normalizeFullNameCase(cell(cells, 2))) ?? normalizeFullNameCase(cell(cells, 2)),
        time23: cell(cells, 3),
        time5: cell(cells, 4),
        club: cell(cells, 7),
        note: cell(cells, 8),
        has400m: cell(cells, 6) !== '',
      };
    });
}

/** 'DNF'/'DSQ' in the 5 km column marks a non-finisher; anything else there is a time or an empty cell. */
function labelOf(entry: SheetEntry): string | null {
  const upper = entry.time5.toUpperCase();

  return STATUS_LABELS.has(upper) ? upper : null;
}

/**
 * One sheet row as the stopwatch would have handed it over: two laps for a 5 km finisher (an unknown
 * 2.3 km split is a null first lap), one lap for a 2.3 km-only runner, no laps for a non-finisher.
 */
function toParticipant(entry: SheetEntry, label: string | null, id: number): Participant {
  const base = { id, gender: null, genderConfidence: GenderConfidence.unknown, genderSource: GenderSource.unknown };
  const club = entry.club;

  if (label !== null) {
    return {
      ...base,
      fullName: entry.fullName,
      totalMs: null,
      lapsMs: [],
      note: entry.note === '' ? label : `${label}${NOTE_SEPARATOR}${entry.note}`,
      club,
    };
  }

  const time5Ms = entry.time5 === '' ? null : parseDuration(entry.time5);
  const time23Ms = entry.time23 === '' ? null : parseDuration(entry.time23);

  if (time5Ms !== null) {
    if (time23Ms !== null && time23Ms >= time5Ms) {
      throw new Error(`line ${entry.line}: 2.3 km split ${entry.time23} is not before the 5 km time ${entry.time5} (${entry.fullName})`);
    }

    return {
      ...base,
      fullName: entry.fullName,
      totalMs: time5Ms,
      lapsMs: time23Ms === null ? [null, time5Ms] : [time23Ms, time5Ms - time23Ms],
      note: entry.note,
      club,
    };
  }

  if (time23Ms !== null) {
    return { ...base, fullName: entry.fullName, totalMs: time23Ms, lapsMs: [time23Ms], note: entry.note, club };
  }

  throw new Error(`line ${entry.line}: no time and no DNF/DSQ label (${entry.fullName}: '${entry.time23}' / '${entry.time5}')`);
}

/** The archive knows this athlete → its gender; otherwise the name inference, as /preview would offer it. */
function resolveGender(participant: Participant, history: AthletesHistory): ResolvedGender {
  const archived = history[normalizeAthleteKey(participant.fullName)]?.gender ?? null;

  if (archived !== null) {
    return {
      participant: { ...participant, gender: archived, genderConfidence: GenderConfidence.high, genderSource: GenderSource.history },
      source: 'history',
    };
  }

  const inference = inferGender(participant.fullName);

  if (inference.gender === null) {
    return { participant, source: 'unresolved' };
  }

  return {
    participant: { ...participant, gender: inference.gender, genderConfidence: inference.confidence, genderSource: inference.source },
    source: inference.source === GenderSource.dictionary ? 'dictionary' : 'heuristic',
  };
}

const archive = readArchive();
const entries = readSheetEntries(await readFile(CSV_PATH, 'utf8'));
const byDate = new Map<string, SheetEntry[]>();

for (const entry of entries) {
  byDate.set(entry.dateIso, [...(byDate.get(entry.dateIso) ?? []), entry]);
}

const dates = [...byDate.keys()].sort();
const skipped = dates.filter((dateIso) => archive.slugs.has(dateIso));
const updates: ProtocolDbEventUpdate[] = [];
const problems: string[] = [];
const genders = new Map<string, { fullName: string; source: GenderSourceKind }>();
const totals = { rows: 0, five: 0, twoThree: 0, status: 0 };
let rolling: AthletesHistory = {};

for (const dateIso of dates) {
  if (archive.slugs.has(dateIso)) {
    continue;
  }

  const eventEntries = byDate.get(dateIso) ?? [];
  const raceNumbers = new Set(eventEntries.map((entry) => entry.raceNumber));

  if (raceNumbers.size !== 1) {
    problems.push(`${dateIso}: several race numbers (${[...raceNumbers].join('/')})`);
  }

  const seenKeys = new Set<string>();
  const statusLabels = new Map<number, string>();
  const participants: Participant[] = eventEntries.map((entry, index) => {
    const id = index + FIRST_PARTICIPANT_ID;
    const key = normalizeAthleteKey(entry.fullName);

    if (seenKeys.has(key)) {
      problems.push(`${dateIso}: ${entry.fullName} is listed twice`);
    }

    seenKeys.add(key);

    if (entry.has400m && !entry.note.includes(DOUBLE_EVENT_NOTE)) {
      problems.push(`${dateIso}: a 400 m time without a '${DOUBLE_EVENT_NOTE}' note (${entry.fullName})`);
    }

    const label = labelOf(entry);

    if (label !== null) {
      statusLabels.set(id, label);
    }

    const resolved = resolveGender(withResolvedNameOrder(toParticipant(entry, label, id), archive.history), archive.history);

    genders.set(normalizeAthleteKey(resolved.participant.fullName), { fullName: resolved.participant.fullName, source: resolved.source });

    return resolved.participant;
  });

  const ordered = orderProtocolParticipants(participants);
  const rows: ProtocolRow[] = buildProtocolRows(participants).map((row, index) => {
    const label = statusLabels.get(ordered[index]?.id ?? -1);

    return label === undefined ? row : { ...row, time5: label };
  });
  const inputs: AutoNoteInput[] = rows.map((row) => ({
    key: normalizeAthleteKey(row.fullName),
    gender: row.gender,
    timeMs: row.totalMs,
    distanceKm: row.distanceKm ?? DNF_DISTANCE_KM,
    dateIso,
  }));
  const autoNotes = buildEventAutoNotes(inputs, { history: rolling, dateIso });
  const notedRows: ProtocolRow[] = rows.map((row, index) => ({ ...row, note: mergeAutoNote(autoNotes[index] ?? '', row.note) }));

  rolling = applyEventToHistory(rolling, { event: { slug: dateIso, dateIso }, results: toEventResults(notedRows) });
  updates.push({
    event: { number: 0, legacyNumber: eventEntries[0]?.raceNumber ?? '', dateIso, ...EVENT_META },
    rows: notedRows,
  });

  const five = notedRows.filter((row) => row.distanceKm === FIVE_KM_DISTANCE_KM).length;
  const twoThree = notedRows.filter((row) => row.totalMs !== null && row.distanceKm !== FIVE_KM_DISTANCE_KM).length;
  const status = notedRows.length - five - twoThree;

  totals.rows += notedRows.length;
  totals.five += five;
  totals.twoThree += twoThree;
  totals.status += status;
  console.log(
    `${dateIso} №${eventEntries[0]?.raceNumber}: ${notedRows.length} участников — 5 км ${five}, 2.3 км ${twoThree}, DNF/DSQ ${status}`,
  );
}

const bySource = new Map<GenderSourceKind, string[]>();

for (const { fullName, source } of genders.values()) {
  bySource.set(source, [...(bySource.get(source) ?? []), fullName]);
}

const count = (source: GenderSourceKind): number => bySource.get(source)?.length ?? 0;

console.log(
  `\nGender of ${genders.size} athletes: archive ${count('history')}, dictionary ${count('dictionary')}, ` +
    `heuristic ${count('heuristic')}, unresolved ${count('unresolved')}`,
);

if (bySource.has('heuristic')) {
  console.log(`  by name ending (check): ${bySource.get('heuristic')?.join(', ')}`);
}

if (bySource.has('unresolved')) {
  problems.push(`gender unresolved for: ${bySource.get('unresolved')?.join(', ')}`);
}

if (skipped.length > 0) {
  console.log(`Skipped ${skipped.length} races already in the archive: ${skipped.join(', ')}`);
}

console.log(`${updates.length} races, ${totals.rows} rows (5 km ${totals.five}, 2.3 км ${totals.twoThree}, DNF/DSQ ${totals.status})`);

if (problems.length > 0) {
  console.error(`\nNothing written — ${problems.length} problem(s):`);

  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }

  process.exit(1);
}

if (DRY_RUN) {
  console.log('Dry run: nothing written.');
  process.exit(0);
}

// `applyEventsToDb` loads the engine through the browser loader, whose `locateFile` resolves the bare
// `sqlite3.wasm` against the working directory: the package's binary is staged there for the write and
// removed afterwards.
const stagedWasm = !existsSync(WASM_CWD_PATH);

if (stagedWasm) {
  await copyFile(SQLITE_WASM_NODE_PATH, WASM_CWD_PATH);
}

let updatedBytes: Uint8Array;

try {
  updatedBytes = await applyEventsToDb(new Uint8Array(await readFile(DB_PATH)), updates);
} finally {
  if (stagedWasm) {
    await rm(WASM_CWD_PATH);
  }
}

await writeFile(DB_PATH, updatedBytes);

const db = new Database(DB_PATH, { readonly: true });
const summary = db
  .query<{ events: number; first: string; last: string }, []>(
    'SELECT COUNT(*) AS events, MIN(date_iso) AS first, MAX(date_iso) AS last FROM events',
  )
  .get();
const resultCount = db.query<{ results: number }, []>('SELECT COUNT(*) AS results FROM results').get();
const ungendered = db.query<{ results: number }, []>('SELECT COUNT(*) AS results FROM results WHERE gender IS NULL').get();
const milestones = [updates[0]?.event.dateIso, updates.at(-1)?.event.dateIso, archive.firstDate].filter(
  (dateIso): dateIso is string => dateIso !== undefined && dateIso !== '',
);
const numbered =
  milestones.length === 0
    ? []
    : db
        .query<{ date_iso: string; number: number; legacy_number: string | null }, string[]>(
          `SELECT date_iso, number, legacy_number FROM events WHERE date_iso IN (${milestones.map((_, index) => `?${index + 1}`).join(', ')}) ORDER BY date_iso`,
        )
        .all(...milestones);

db.close();

console.log(
  `\nWritten: ${summary?.events} events (${summary?.first} → ${summary?.last}), ${resultCount?.results} results, ${ungendered?.results} without gender`,
);

for (const row of numbered) {
  console.log(`  ${row.date_iso}: №${row.number}, организаторы №${row.legacy_number ?? '—'}`);
}
