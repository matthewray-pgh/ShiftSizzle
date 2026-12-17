// @vitest-environment node
//
// Rehearses migration 0011 on data saved in the old, name-keyed format: a
// business with two locations, times and per-day times, coverage, two
// employees' availability, a published and a draft week, and a call-out.
// After 0011 (and 0012) every schedule must still put the same people on the
// same shifts once ids are read back as names.
import { beforeAll, describe, expect, it } from 'vitest';

import { applyMigration, createDatabase, migrationFiles, one as queryOne } from './pglite';

let db;
const ids = {};
const one = (sql, params) => queryOne(db, sql, params);

const OLD_ASSIGNMENTS = (ada) => ({
  [ada]: { Monday: ['Open', 'Close'], Tuesday: [], Saturday: ['Close'] },
});
const OLD_REQUIREMENTS = { Monday: { Open: 2, Mid: 0, Close: 1 }, Saturday: { Close: 1 } };

// Reads a rewritten assignment bucket back as names, via the location's defs.
const namesFor = (defs, assignments) => {
  const nameById = Object.fromEntries(defs.map((def) => [def.id, def.name]));

  return Object.fromEntries(Object.entries(assignments).map(([employeeId, byDay]) => [
    employeeId,
    Object.fromEntries(Object.entries(byDay).map(([day, shifts]) => [day, shifts.map((id) => nameById[id] ?? `?${id}`)])),
  ]));
};

beforeAll(async () => {
  db = await createDatabase();
  const files = migrationFiles();
  const before = files.filter((file) => file < '0011');

  for (const file of before) {
    await applyMigration(db, file);
  }

  ids.orgA = (await one("insert into organizations (name) values ('Cafe A') returning id")).id;
  ids.orgB = (await one("insert into organizations (name) values ('Bar B') returning id")).id;

  ids.l1 = (await one(
    `insert into locations (org_id, name, shift_types, shift_times, role_coverage) values ($1, 'Main', $2, $3, $4) returning id`,
    [
      ids.orgA,
      ['Open', 'Mid', 'Close'],
      {
        Open: { startTime: '10:00', endTime: '16:00' },
        Close: {
          startTime: '16:00',
          endTime: '',
          byDay: { Saturday: { startTime: '17:00', endTime: '' }, Monday: { startTime: '', endTime: '' } },
        },
      },
      { Server: { Monday: { Open: 2, Mid: 0, Close: 1 } } },
    ],
  )).id;
  ids.l2 = (await one(
    `insert into locations (org_id, name, shift_types) values ($1, 'Second', $2) returning id`,
    [ids.orgA, ['Lunch', 'Close']],
  )).id;
  ids.lEmpty = (await one(
    `insert into locations (org_id, name, shift_types) values ($1, 'Unset', '{}') returning id`,
    [ids.orgA],
  )).id;
  ids.lb = (await one(
    `insert into locations (org_id, name, shift_types) values ($1, 'Bar', $2) returning id`,
    [ids.orgB, ['Open']],
  )).id;

  ids.ada = (await one("insert into employees (org_id, location_id, name) values ($1, $2, 'Ada') returning id", [ids.orgA, ids.l1])).id;
  ids.bo = (await one("insert into employees (org_id, location_id, name) values ($1, $2, 'Bo') returning id", [ids.orgA, ids.l2])).id;

  await one(
    'insert into employee_availability (employee_id, org_id, availability) values ($1, $2, $3) returning employee_id',
    [ids.ada, ids.orgA, { Monday: ['Open', 'Close'], Tuesday: [] }],
  );
  await one(
    'insert into employee_availability (employee_id, org_id, availability) values ($1, $2, $3) returning employee_id',
    [ids.bo, ids.orgA, { Monday: ['Lunch', 'Close'] }],
  );

  for (const [status, startDate] of [['published', '2026-01-05'], ['draft', '2026-01-12']]) {
    await one(
      `insert into schedule_records (org_id, location_id, start_date, end_date, role, status, requirements, assignments)
       values ($1, $2, $3, $3, 'Server', $4, $5, $6) returning id`,
      [ids.orgA, ids.l1, startDate, status, OLD_REQUIREMENTS, OLD_ASSIGNMENTS(ids.ada)],
    );
  }

  await one(
    `insert into call_outs (org_id, location_id, week_start_date, role, day, shift, employee_id)
     values ($1, $2, '2026-01-05', 'Server', 'Monday', 'Close', $3) returning id`,
    [ids.orgA, ids.l1, ids.ada],
  );

  await applyMigration(db, '0011_shift_ids_and_staff_privacy.sql');

  ids.defs = Object.fromEntries((await db.query('select id, shift_defs from locations')).rows.map((row) => [row.id, row.shift_defs]));
}, 60_000);

describe('migration 0011 on old-format data', () => {
  it('turns each location\'s shift names and times into shift definitions, in order', () => {
    const [open, mid, close] = ids.defs[ids.l1];

    expect(open).toEqual({ id: open.id, name: 'Open', start: '10:00', end: '16:00' });
    expect(mid).toEqual({ id: mid.id, name: 'Mid', start: '', end: '' });
    // Monday's override was blank, so only Saturday is kept.
    expect(close).toEqual({ id: close.id, name: 'Close', start: '16:00', end: '', byDay: { Saturday: { start: '17:00', end: '' } } });
    expect(new Set([open.id, mid.id, close.id]).size).toBe(3);
  });

  it('gives the same name the same id at every location of a business, and a different one elsewhere', () => {
    const closeAtMain = ids.defs[ids.l1].find((def) => def.name === 'Close').id;
    const closeAtSecond = ids.defs[ids.l2].find((def) => def.name === 'Close').id;
    const openAtA = ids.defs[ids.l1].find((def) => def.name === 'Open').id;
    const openAtB = ids.defs[ids.lb].find((def) => def.name === 'Open').id;

    expect(closeAtSecond).toBe(closeAtMain);
    expect(openAtB).not.toBe(openAtA);
  });

  it('treats an empty shift list as Open, Mid and Close, as the app did', () => {
    expect(ids.defs[ids.lEmpty].map((def) => def.name)).toEqual(['Open', 'Mid', 'Close']);
    expect(ids.defs[ids.lEmpty][0].id).toBe(ids.defs[ids.l1][0].id);
  });

  it('keeps the same people on the same shifts in published and draft weeks', async () => {
    const { rows } = await db.query('select status, requirements, assignments from schedule_records order by start_date');

    expect(rows.map((row) => row.status)).toEqual(['published', 'draft']);
    rows.forEach((row) => {
      expect(namesFor(ids.defs[ids.l1], row.assignments)).toEqual(OLD_ASSIGNMENTS(ids.ada));
    });

    const [open, mid, close] = ids.defs[ids.l1].map((def) => def.id);
    expect(rows[0].requirements).toEqual({ Monday: { [open]: 2, [mid]: 0, [close]: 1 }, Saturday: { [close]: 1 } });
  });

  it('rewrites coverage, availability and call-outs to the same ids', async () => {
    const [open, mid, close] = ids.defs[ids.l1].map((def) => def.id);
    const [lunch] = ids.defs[ids.l2].map((def) => def.id);

    expect((await one('select role_coverage from locations where id = $1', [ids.l1])).role_coverage)
      .toEqual({ Server: { Monday: { [open]: 2, [mid]: 0, [close]: 1 } } });

    expect((await one('select availability from employee_availability where employee_id = $1', [ids.ada])).availability)
      .toEqual({ Monday: [open, close], Tuesday: [] });
    expect((await one('select availability from employee_availability where employee_id = $1', [ids.bo])).availability)
      .toEqual({ Monday: [lunch, close] });

    expect((await one('select shift from call_outs')).shift).toBe(close);
  });

  it('leaves no temporary helper functions behind', async () => {
    const { rows } = await db.query("select proname from pg_proc where proname like '\\_mig\\_%'");
    expect(rows).toEqual([]);
  });

  it('applies 0012 afterwards and keeps the shift definitions', async () => {
    for (const file of migrationFiles().filter((name) => name >= '0012')) {
      await applyMigration(db, file);
    }

    const { rows } = await db.query(
      "select column_name from information_schema.columns where table_name in ('locations', 'organizations') and column_name in ('shift_types', 'shift_times')",
    );
    expect(rows).toEqual([]);
    expect((await one('select shift_defs from locations where id = $1', [ids.l1])).shift_defs).toEqual(ids.defs[ids.l1]);
  });
});
