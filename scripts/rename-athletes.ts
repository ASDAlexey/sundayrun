/**
 * One-off fix: two athletes the archive spelled differently from the organisers' sheet, so the
 * 2017-2019 import (scripts/import-history-2017-2019.ts) opened a second profile for each of them.
 * The organisers confirmed: «Кузьмин Влад» (the archive, 9 races of 2019-2021) is Кузьмин
 * Владислав (the sheet, 30 races of 2017-2019), and «Соколянская Ярославна» (the archive,
 * 2021-06-27) is a typo for Соколянская Ярослава (the sheet, 3 races of 2017-2018).
 *
 * The rename goes through the production write path rather than an UPDATE: every event with a row
 * under an old spelling is re-published with the right one in one batch, so `applyEventsToDb`
 * drops the old rollup contribution, rebuilds the athletes/runs/participations tables, and
 * recomputes notes, the event summary counts and `meta.overallStats` the way a real publication
 * does. Nothing else in those events changes: times, places, clubs and the stored notes are handed
 * back as they were, and so is the weather (read out first, as scripts/fix-handygo-name.ts does).
 *
 * Idempotent: with no row left under an old spelling it reports so and writes nothing.
 * Dry run (everything but the write): bun scripts/rename-athletes.ts --dry-run
 */
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';

import { normalizeAthleteKey } from '../src/app/core/history/athlete-key';
import { type ProtocolRow } from '../src/app/core/models/protocol-row.interface';
import { type RaceEvent } from '../src/app/core/models/race-event.interface';
import { type EventWeather } from '../src/app/core/weather/event-weather.interface';
import { asGender } from '../src/app/core/sqlite/protocol-db-read';
import { applyEventsToDb } from '../src/app/core/sqlite/protocol-db-write';
import { type ProtocolDbEventUpdate } from '../src/app/core/sqlite/protocol-db-write.interface';
import { SQLITE_WASM_NODE_PATH } from '../src/app/core/sqlite/sqlite-loader-node.constant';

const DB_PATH = 'data/sundayrun.db';
const BACKUP_PATH = 'data/sundayrun.db.before-rename';
const WASM_CWD_PATH = 'sqlite3.wasm';
const DRY_RUN = process.argv.includes('--dry-run');

/** The archive's spelling → the athlete's name as the organisers spell it. */
const RENAMES: ReadonlyMap<string, string> = new Map([
  ['Кузьмин Влад', 'Кузьмин Владислав'],
  ['Соколянская Ярославна', 'Соколянская Ярослава'],
]);

interface EventRow {
  number: number;
  legacy_number: string | null;
  city: string;
  park: string;
  club_name: string;
  chairman: string;
}

interface ResultRow {
  idx: number;
  full_name: string;
  time23: string;
  time5: string;
  total_ms: number | null;
  distance_km: number | null;
  gender: string | null;
  place_m: number | null;
  place_f: number | null;
  club: string;
  note: string;
}

interface WeatherRow {
  temperature_c: number | null;
  apparent_c: number | null;
  precipitation_mm: number | null;
  wind_kmh: number | null;
  weather_code: number | null;
  recent_precipitation_mm: number | null;
}

const source = new Database(DB_PATH, { readonly: true });
const slugs = new Set<string>();

for (const wrongName of RENAMES.keys()) {
  for (const row of source.query<{ slug: string }, [string]>('SELECT DISTINCT slug FROM results WHERE full_name = ?1').all(wrongName)) {
    slugs.add(row.slug);
  }
}

const orderedSlugs = [...slugs].sort();

for (const [wrongName, rightName] of RENAMES) {
  const wrong = source.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM results WHERE full_name = ?1').get(wrongName)?.n ?? 0;
  const right = source.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM results WHERE full_name = ?1').get(rightName)?.n ?? 0;

  console.log(`«${wrongName}» → «${rightName}»: ${wrong} rows under the old spelling, ${right} under the right one`);
}

if (orderedSlugs.length === 0) {
  console.log('\nNothing to rename: no row is stored under an old spelling.');
  source.close();
  process.exit(0);
}

const updates: ProtocolDbEventUpdate[] = orderedSlugs.map((slug) => {
  const eventRow = source
    .query<EventRow, [string]>('SELECT number, legacy_number, city, park, club_name, chairman FROM events WHERE slug = ?1')
    .get(slug);

  if (eventRow === null) {
    throw new Error(`Event ${slug} not found`);
  }

  const resultRows = source
    .query<ResultRow, [string]>(
      'SELECT idx, full_name, time23, time5, total_ms, distance_km, gender, place_m, place_f, club, note FROM results WHERE slug = ?1 ORDER BY idx',
    )
    .all(slug);

  const weatherRow = source
    .query<WeatherRow, [string]>(
      'SELECT temperature_c, apparent_c, precipitation_mm, wind_kmh, weather_code, recent_precipitation_mm FROM event_weather WHERE slug = ?1',
    )
    .get(slug);

  const event: RaceEvent = {
    number: eventRow.number,
    legacyNumber: eventRow.legacy_number,
    dateIso: slug,
    city: eventRow.city,
    park: eventRow.park,
    clubName: eventRow.club_name,
    chairman: eventRow.chairman,
  };

  const weather: EventWeather | null =
    weatherRow === null
      ? null
      : {
          temperatureC: weatherRow.temperature_c,
          apparentC: weatherRow.apparent_c,
          precipitationMm: weatherRow.precipitation_mm,
          windKmh: weatherRow.wind_kmh,
          weatherCode: weatherRow.weather_code,
          recentPrecipitationMm: weatherRow.recent_precipitation_mm,
        };

  const rows: ProtocolRow[] = resultRows.map((row) => ({
    index: row.idx,
    fullName: RENAMES.get(row.full_name) ?? row.full_name,
    time23: row.time23,
    time5: row.time5,
    totalMs: row.total_ms,
    distanceKm: row.distance_km,
    gender: asGender(row.gender),
    placeM: row.place_m,
    placeF: row.place_f,
    club: row.club,
    note: row.note,
  }));

  return { event, rows, weather };
});

source.close();

// The rename must join two rows of one event into one athlete, never clone: both spellings in the
// same event would leave it with the athlete listed twice.
for (const update of updates) {
  const keys = update.rows.map((row) => normalizeAthleteKey(row.fullName));
  const duplicated = keys.find((key, index) => keys.indexOf(key) !== index);

  if (duplicated !== undefined) {
    throw new Error(`${update.event.dateIso}: two rows would share the athlete '${duplicated}'`);
  }
}

console.log(`\nRe-publishing ${updates.length} events: ${orderedSlugs.join(', ')}`);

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

await copyFile(DB_PATH, BACKUP_PATH);

try {
  await writeFile(DB_PATH, await applyEventsToDb(new Uint8Array(await readFile(DB_PATH)), updates));
} finally {
  if (stagedWasm) {
    await rm(WASM_CWD_PATH);
  }
}

const fixed = new Database(DB_PATH, { readonly: true });

console.log(`Backup: ${BACKUP_PATH}`);

for (const [wrongName, rightName] of RENAMES) {
  const athlete = fixed
    .query<{ key: string; display_name: string; gender: string | null; best_ms: number | null }, [string]>(
      'SELECT key, display_name, gender, best_ms FROM athletes WHERE key = ?1',
    )
    .get(normalizeAthleteKey(rightName));

  console.log(`\n«${rightName}»:`);
  console.log(
    `  athletes: ${athlete === undefined || athlete === null ? 'MISSING' : `${athlete.key} | ${athlete.display_name} | ${athlete.gender} | best ${athlete.best_ms}`}`,
  );
  console.log(
    `  rows still under the old spelling: ${fixed.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM results WHERE full_name = ?1').get(wrongName)?.n ?? 0}`,
  );

  for (const row of fixed
    .query<{ slug: string; time5: string; note: string }, [string]>(
      'SELECT slug, time5, note FROM results WHERE full_name = ?1 ORDER BY slug',
    )
    .all(rightName)) {
    console.log(`  ${row.slug}  ${row.time5}  note: '${row.note}'`);
  }
}

fixed.close();
