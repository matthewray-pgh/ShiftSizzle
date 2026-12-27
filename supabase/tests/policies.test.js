// @vitest-environment node
//
// Runs every migration in supabase/migrations against an in-memory Postgres (PGlite)
// with a stand-in `auth` schema, then acts as different users to check the
// row-level security policies and security-definer functions: each tenant
// boundary holds, each role can do what the app needs, and nothing more.
import { beforeAll, describe, expect, it } from 'vitest';

import { applyMigration, createDatabase, migrationFiles, one as queryOne, runAs } from './pglite';

let db;
const ids = {};

const one = (sql, params) => queryOne(db, sql, params);
const as = (uid, sql, params = []) => runAs(db, uid, sql, params);

const addUser = async (email, meta = {}) =>
  (await one('insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id', [email, meta])).id;

const addMember = async (orgId, userId, role, status, email, employeeId = null) =>
  (await one(
    'insert into memberships (org_id, user_id, account_role, status, invited_email, employee_id, accepted_at) values ($1, $2, $3, $4, $5, $6, now()) returning id',
    [orgId, userId, role, status, email, employeeId],
  )).id;

const addEmployee = async (orgId, locationId, name) =>
  (await one('insert into employees (org_id, location_id, name, roles) values ($1, $2, $3, $4) returning id', [orgId, locationId, name, ['Barista']])).id;

beforeAll(async () => {
  db = await createDatabase();

  for (const file of migrationFiles()) {
    await applyMigration(db, file);
  }

  // Two businesses. A has two locations, an owner, a manager scoped to the
  // first location, a staff member linked to a roster row, and a removed
  // manager. B has an owner and a manager. Plus a user with no workspace.
  ids.ownerA = await addUser('owner-a@example.com');
  ids.managerA = await addUser('manager-a@example.com');
  ids.staffA = await addUser('staff-a@example.com');
  ids.exManagerA = await addUser('ex-a@example.com');
  ids.ownerB = await addUser('owner-b@example.com');
  ids.managerB = await addUser('manager-b@example.com');
  ids.stranger = await addUser('stranger@example.com');

  ids.orgA = (await as(ids.ownerA, "select create_organization('Cafe A') as id")).rows[0].id;
  ids.orgB = (await as(ids.ownerB, "select create_organization('Bar B') as id")).rows[0].id;
  ids.la1 = (await one('select id from locations where org_id = $1', [ids.orgA])).id;
  ids.la2 = (await one("insert into locations (org_id, name) values ($1, 'Second') returning id", [ids.orgA])).id;
  ids.lb = (await one('select id from locations where org_id = $1', [ids.orgB])).id;

  ids.empA = await addEmployee(ids.orgA, ids.la1, 'Ada');
  ids.empStaff = await addEmployee(ids.orgA, ids.la1, 'Sam');
  ids.empA2 = await addEmployee(ids.orgA, ids.la2, 'Lee');
  ids.empB = await addEmployee(ids.orgB, ids.lb, 'Bea');

  ids.mManagerA = await addMember(ids.orgA, ids.managerA, 'manager', 'active', 'manager-a@example.com');
  await addMember(ids.orgA, ids.staffA, 'staff', 'active', 'staff-a@example.com', ids.empStaff);
  await addMember(ids.orgA, ids.exManagerA, 'manager', 'disabled', 'ex-a@example.com');
  ids.mManagerB = await addMember(ids.orgB, ids.managerB, 'manager', 'active', 'manager-b@example.com');
  await one('insert into membership_locations (membership_id, location_id) values ($1, $2) returning id', [ids.mManagerA, ids.la1]);
  ids.mOwnerA = (await one("select id from memberships where org_id = $1 and account_role = 'owner'", [ids.orgA])).id;
}, 60_000);

describe('reading and saving the roster', () => {
  it('lets every role read employees without a policy error', async () => {
    for (const uid of [ids.ownerA, ids.managerA, ids.staffA]) {
      const result = await as(uid, 'select id from employees');
      expect(result.ok, result.error).toBe(true);
    }
  });

  it('scopes a manager to their own locations', async () => {
    const { rows } = await as(ids.managerA, 'select id from employees');
    const visible = rows.map((row) => row.id);

    expect(visible).toEqual(expect.arrayContaining([ids.empA, ids.empStaff]));
    expect(visible).not.toContain(ids.empA2);
  });

  it('accepts the upsert and update the app sends for an employee', async () => {
    const upsert = await as(
      ids.ownerA,
      'insert into employees (id, org_id, location_id, name) values ($1, $2, $3, $4) on conflict (id) do update set name = excluded.name',
      [ids.empA, ids.orgA, ids.la1, 'Ada Lovelace'],
    );
    expect(upsert.ok, upsert.error).toBe(true);

    const update = await as(ids.managerA, "update employees set title = 'Lead' where id = $1", [ids.empA]);
    expect(update.ok, update.error).toBe(true);
    expect((await one('select name, title from employees where id = $1', [ids.empA]))).toEqual({ name: 'Ada Lovelace', title: 'Lead' });
  });

  it('never shows one business another business\'s employees', async () => {
    const { rows } = await as(ids.ownerA, 'select id from employees where org_id = $1', [ids.orgB]);
    expect(rows).toEqual([]);
  });

  it('lets staff change only their own contact details', async () => {
    await as(ids.staffA, "update employees set roles = '{Manager}', shifts_per_week = 7, contact = '555-0100' where id = $1", [ids.empStaff]);

    expect(await one('select roles, shifts_per_week, contact from employees where id = $1', [ids.empStaff]))
      .toEqual({ roles: ['Barista'], shifts_per_week: 5, contact: '555-0100' });
  });
});

describe('memberships and invites', () => {
  it('stops a manager from writing memberships directly', async () => {
    const result = await as(
      ids.managerA,
      "insert into memberships (org_id, user_id, account_role, status, invited_email) values ($1, $2, 'owner', 'active', 'me-too@example.com')",
      [ids.orgA, ids.managerA],
    );
    expect(result.ok).toBe(false);
  });

  it('activates a pending invite for the invited email, ignoring case', async () => {
    const pending = (await one("insert into memberships (org_id, account_role, status, invited_email) values ($1, 'staff', 'invited', 'New.Hire@Example.com') returning id", [ids.orgA])).id;
    const newHire = await addUser('new.hire@example.com', { invited_membership_id: pending });

    expect(await one('select user_id, status from memberships where id = $1', [pending])).toEqual({ user_id: newHire, status: 'active' });
  });

  it('does not let a signup claim someone else\'s membership', async () => {
    await addUser('evil@example.com', { invited_membership_id: ids.mOwnerA });
    expect((await one('select user_id from memberships where id = $1', [ids.mOwnerA])).user_id).toBe(ids.ownerA);

    const pending = (await one("insert into memberships (org_id, account_role, status, invited_email) values ($1, 'manager', 'invited', 'someone@example.com') returning id", [ids.orgA])).id;
    await addUser('impostor@example.com', { invited_membership_id: pending });
    expect((await one('select status from memberships where id = $1', [pending])).status).toBe('invited');
  });
});

describe('creating workspaces', () => {
  it('allows one workspace per user, with a sensible name', async () => {
    expect((await as(ids.managerA, "select create_organization('Another')")).ok).toBe(false);
    expect((await as(ids.stranger, 'select create_organization($1)', ['x'.repeat(150)])).ok).toBe(false);
    expect((await as(null, "select create_organization('Anon')")).ok).toBe(false);

    const created = await as(ids.stranger, "select create_organization('  Stranger Things  ') as id");
    expect(created.ok, created.error).toBe(true);
    expect((await one('select name from organizations where id = $1', [created.rows[0].id])).name).toBe('Stranger Things');
  });
});

describe('locations', () => {
  it('lets only the owner create a location in their own business', async () => {
    const owner = await as(ids.ownerA, "select create_location($1, 'Third')", [ids.orgA]);
    expect(owner.ok, owner.error).toBe(true);

    expect((await as(ids.managerA, "select create_location($1, 'Nope')", [ids.orgA])).ok).toBe(false);
    expect((await as(ids.exManagerA, "select create_location($1, 'Nope')", [ids.orgA])).ok).toBe(false);
    expect((await as(ids.ownerB, "select create_location($1, 'Nope')", [ids.orgA])).ok).toBe(false);
    expect((await as(null, "select create_location($1, 'Nope')", [ids.orgA])).ok).toBe(false);
  });

  it('limits who can move an employee to another location', async () => {
    const reassign = (uid, employeeId, locationId) =>
      as(uid, 'select reassign_employee_home_location($1, $2)', [employeeId, locationId]);

    expect((await reassign(ids.staffA, ids.empA, ids.la2)).ok).toBe(false);
    expect((await reassign(ids.managerA, ids.empA, ids.la2)).ok).toBe(false); // no access to la2
    expect((await reassign(ids.ownerA, ids.empA, ids.lb)).ok).toBe(false); // other business

    const owner = await reassign(ids.ownerA, ids.empA, ids.la2);
    expect(owner.ok, owner.error).toBe(true);
    await one('update employees set location_id = $2 where id = $1 returning id', [ids.empA, ids.la1]);
  });

  it('keeps location grants inside the business', async () => {
    const grant = (uid, employeeId, locationId) =>
      as(uid, 'insert into employee_location_access (employee_id, location_id) values ($1, $2)', [employeeId, locationId]);

    expect((await grant(ids.ownerA, ids.empB, ids.lb)).ok).toBe(false);
    expect((await grant(ids.managerA, ids.empStaff, ids.la2)).ok).toBe(false);

    const owner = await grant(ids.ownerA, ids.empA, ids.la2);
    expect(owner.ok, owner.error).toBe(true);
    expect((await as(ids.staffA, 'select employee_id from employee_location_access')).ok).toBe(true);
  });

  it('keeps manager location access inside the business', async () => {
    const grant = (uid, membershipId, locationId) =>
      as(uid, 'insert into membership_locations (membership_id, location_id) values ($1, $2)', [membershipId, locationId]);

    expect((await grant(ids.ownerA, ids.mManagerB, ids.lb)).ok).toBe(false);
    expect((await grant(ids.ownerA, ids.mManagerA, ids.lb)).ok).toBe(false);

    const owner = await grant(ids.ownerA, ids.mManagerA, ids.la2);
    expect(owner.ok, owner.error).toBe(true);
  });
});

describe('what staff can read (0011)', () => {
  beforeAll(async () => {
    await one("update employees set contact = '555-0199', email = 'ada@example.com' where id = $1 returning id", [ids.empA]);
    await one(
      "insert into employee_availability (employee_id, org_id, availability) values ($1, $2, '{\"Monday\": []}') returning employee_id",
      [ids.empA, ids.orgA],
    );
    await one(
      "insert into employee_availability (employee_id, org_id, availability) values ($1, $2, '{\"Monday\": []}') returning employee_id",
      [ids.empStaff, ids.orgA],
    );
    ids.published = (await one(
      "insert into schedule_records (org_id, location_id, start_date, end_date, role, status) values ($1, $2, '2026-01-05', '2026-01-11', 'Barista', 'published') returning id",
      [ids.orgA, ids.la1],
    )).id;
    ids.draft = (await one(
      "insert into schedule_records (org_id, location_id, start_date, end_date, role, status) values ($1, $2, '2026-01-12', '2026-01-18', 'Barista', 'draft') returning id",
      [ids.orgA, ids.la1],
    )).id;
  });

  it('shows staff published schedules but never drafts', async () => {
    const staff = (await as(ids.staffA, 'select id from schedule_records')).rows.map((row) => row.id);
    expect(staff).toContain(ids.published);
    expect(staff).not.toContain(ids.draft);

    for (const uid of [ids.ownerA, ids.managerA]) {
      const visible = (await as(uid, 'select id from schedule_records')).rows.map((row) => row.id);
      expect(visible).toEqual(expect.arrayContaining([ids.published, ids.draft]));
    }
  });

  it('hides coworkers\' phone and email from staff, but not their own', async () => {
    const coworker = await as(ids.staffA, 'select contact, email from employees where id = $1', [ids.empA]);
    expect(coworker.rows).toEqual([]);

    const own = await as(ids.staffA, 'select id, contact from employees');
    expect(own.rows.map((row) => row.id)).toEqual([ids.empStaff]);

    const manager = await as(ids.managerA, 'select contact from employees where id = $1', [ids.empA]);
    expect(manager.rows).toEqual([{ contact: '555-0199' }]);
  });

  it('gives staff a directory of coworkers without contact details', async () => {
    const directory = await as(ids.staffA, 'select * from employee_directory');
    expect(directory.ok, directory.error).toBe(true);

    const visible = directory.rows.map((row) => row.id);
    expect(visible).toEqual(expect.arrayContaining([ids.empA, ids.empStaff]));
    expect(visible).not.toContain(ids.empA2); // another location
    expect(visible).not.toContain(ids.empB); // another business
    expect(Object.keys(directory.rows[0]).sort()).toEqual(['id', 'location_id', 'name', 'org_id', 'roles', 'status']);

    expect((await as(ids.staffA, 'select contact from employee_directory')).ok).toBe(false);
  });

  it('keeps the directory inside the caller\'s business', async () => {
    const ownerB = (await as(ids.ownerB, 'select id from employee_directory')).rows.map((row) => row.id);
    expect(ownerB).toEqual([ids.empB]);

    expect((await as(ids.stranger, 'select id from employee_directory')).rows).toEqual([]);
    expect((await as(null, 'select id from employee_directory')).ok).toBe(false);
  });

  it('shows staff only their own availability', async () => {
    const staff = (await as(ids.staffA, 'select employee_id from employee_availability')).rows.map((row) => row.employee_id);
    expect(staff).toEqual([ids.empStaff]);

    const manager = (await as(ids.managerA, 'select employee_id from employee_availability')).rows.map((row) => row.employee_id);
    expect(manager).toEqual(expect.arrayContaining([ids.empA, ids.empStaff]));
  });

  it('still lets staff save their own availability', async () => {
    const saved = await as(
      ids.staffA,
      "insert into employee_availability (employee_id, org_id, availability) values ($1, $2, '{\"Monday\": [\"sh_open\"]}') on conflict (employee_id) do update set availability = excluded.availability",
      [ids.empStaff, ids.orgA],
    );
    expect(saved.ok, saved.error).toBe(true);
  });
});

describe('shift definitions (0011, 0012)', () => {
  it('starts every new location with Open, Mid and Close', async () => {
    const { shift_defs: defs } = await one('select shift_defs from locations where id = $1', [ids.la1]);
    expect(defs.map((def) => [def.id, def.name])).toEqual([['sh_open', 'Open'], ['sh_mid', 'Mid'], ['sh_close', 'Close']]);
  });

  it('copies shift definitions when the owner creates a location from another', async () => {
    await one(
      `update locations set shift_defs = '[{"id": "sh_custom", "name": "Brunch", "start": "09:00", "end": ""}]' where id = $1 returning id`,
      [ids.la2],
    );
    const created = await as(ids.ownerA, "select create_location($1, 'Copy', $2) as id", [ids.orgA, ids.la2]);
    expect(created.ok, created.error).toBe(true);

    const { shift_defs: defs } = await one('select shift_defs from locations where id = $1', [created.rows[0].id]);
    expect(defs).toEqual([{ id: 'sh_custom', name: 'Brunch', start: '09:00', end: '' }]);
  });

  it('gives every location a usual shifts per week of 5, kept between 1 and 7', async () => {
    const { usual_shifts_per_week: usual } = await one('select usual_shifts_per_week from locations where id = $1', [ids.la2]);
    expect(usual).toBe(5);

    for (const bad of [0, 8]) {
      await expect(db.query('update locations set usual_shifts_per_week = $1 where id = $2', [bad, ids.la2])).rejects.toThrow();
    }
    await one('update locations set usual_shifts_per_week = 7 where id = $1 returning id', [ids.la2]);
  });

  it('copies usual shifts per week when the owner creates a location from another, and uses 5 otherwise', async () => {
    await one('update locations set usual_shifts_per_week = 4 where id = $1 returning id', [ids.la2]);

    const copied = await as(ids.ownerA, "select create_location($1, 'Copy usual', $2) as id", [ids.orgA, ids.la2]);
    expect(copied.ok, copied.error).toBe(true);
    expect((await one('select usual_shifts_per_week from locations where id = $1', [copied.rows[0].id])).usual_shifts_per_week).toBe(4);

    const fresh = await as(ids.ownerA, "select create_location($1, 'Fresh usual') as id", [ids.orgA]);
    expect(fresh.ok, fresh.error).toBe(true);
    expect((await one('select usual_shifts_per_week from locations where id = $1', [fresh.rows[0].id])).usual_shifts_per_week).toBe(5);
  });

  it('removes the old name-keyed columns', async () => {
    const { rows } = await db.query(
      "select table_name, column_name from information_schema.columns where column_name in ('shift_types', 'shift_times')",
    );
    expect(rows).toEqual([]);
  });
});

describe('other_location_shift_counts', () => {
  const WEEK = ['2026-03-02', '2026-03-08']; // Monday to Sunday at the first location

  beforeAll(async () => {
    // An earlier test lets manager A into the second location; take that
    // back so they really can't read it.
    await db.query('delete from membership_locations where membership_id = $1 and location_id = $2', [ids.mManagerA, ids.la2]);

    // The second location runs Sunday-to-Saturday weeks. Its week of
    // 1 March has Ada on Sunday 1 March (before the first location's week),
    // Monday 2 March and Saturday 7 March, and Lee on a Tuesday, as a draft.
    await one(
      "insert into schedule_records (org_id, location_id, start_date, end_date, role, status, assignments) values ($1, $2, '2026-03-01', '2026-03-07', 'Barista', 'draft', $3) returning id",
      [ids.orgA, ids.la2, { [ids.empA]: { Sunday: ['sh_open'], Monday: ['sh_open'], Saturday: ['sh_close'] }, [ids.empA2]: { Tuesday: ['sh_mid'] }, 'not-a-person': { Monday: ['sh_open'] } }],
    );
    // A published week at the first location itself, which must not count.
    await one(
      "insert into schedule_records (org_id, location_id, start_date, end_date, role, status, assignments) values ($1, $2, '2026-03-02', '2026-03-08', 'Barista', 'published', $3) returning id",
      [ids.orgA, ids.la1, { [ids.empA]: { Monday: ['sh_mid'], Tuesday: ['sh_mid'] } }],
    );
  });

  const counts = async (uid, locationId = ids.la1, [start, end] = WEEK) => {
    const result = await as(uid, 'select employee_id, shift_count from other_location_shift_counts($1, $2, $3) order by shift_count desc', [locationId, start, end]);
    return result.ok ? Object.fromEntries(result.rows.map((row) => [row.employee_id, row.shift_count])) : result;
  };

  it('counts shifts at the other locations by their real dates, drafts included', async () => {
    expect(await counts(ids.ownerA)).toEqual({ [ids.empA]: 2, [ids.empA2]: 1 });
  });

  it('gives a manager the counts for a location they cannot read', async () => {
    expect((await as(ids.managerA, 'select id from schedule_records where location_id = $1', [ids.la2])).rows).toEqual([]);
    expect(await counts(ids.managerA)).toEqual({ [ids.empA]: 2, [ids.empA2]: 1 });
  });

  it('returns only employee ids and counts', async () => {
    const result = await as(ids.ownerA, 'select * from other_location_shift_counts($1, $2, $3)', [ids.la1, ...WEEK]);
    expect(Object.keys(result.rows[0]).sort()).toEqual(['employee_id', 'shift_count']);
  });

  it('refuses staff, anonymous callers, other businesses and people with no workspace', async () => {
    for (const uid of [ids.staffA, null, ids.stranger, ids.exManagerA]) {
      expect((await counts(uid)).ok).toBe(false);
    }
    expect((await counts(ids.ownerB)).ok).toBe(false); // location A1 isn't theirs
    expect(await counts(ids.ownerB, ids.lb)).toEqual({});
  });

  it('leaves out archived locations', async () => {
    await one('update locations set is_archived = true where id = $1 returning id', [ids.la2]);
    expect(await counts(ids.ownerA)).toEqual({});
    await one('update locations set is_archived = false where id = $1 returning id', [ids.la2]);
  });
});
