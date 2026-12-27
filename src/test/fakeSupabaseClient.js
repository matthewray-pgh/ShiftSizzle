// Hand-rolled in-memory fake for @supabase/supabase-js, implementing just
// the query-builder/auth/realtime/functions surface AppState.jsx,
// AuthState.jsx, supabaseSync.js, and Team.jsx's invite UI actually call.
// Mirrors this project's existing "hand-rolled fixture" test style rather
// than pulling in a full mocking library.

const clone = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

// Test-only shorthand: `shiftTypes: ['Open', 'Close']` (plus optional
// `shiftTimes: { Open: { startTime, endTime } }`) becomes shift definitions
// whose id is the name, so fixtures can key availability and assignments by
// readable names. The app itself only ever reads `shiftDefs`.
export const shiftDefsFromNames = (names = [], times = {}) =>
  names.map((name) => ({
    id: name,
    name,
    start: times?.[name]?.startTime ?? '',
    end: times?.[name]?.endTime ?? '',
  }));

// What the signed-in member may read, standing in for the row-level
// security in migration 0011: staff see only their own employee row and
// availability, and only published schedules. Everyone else sees it all.
const visibleRows = (tables, tableName, session) => {
  const rows = tables[tableName];
  const membership = tables.memberships.find((row) => row.user_id === session?.user?.id && row.status === 'active');

  if (membership?.account_role !== 'staff') {
    return rows;
  }

  if (tableName === 'employees' || tableName === 'employee_availability') {
    const idColumn = tableName === 'employees' ? 'id' : 'employee_id';
    return rows.filter((row) => row[idColumn] === membership.employee_id);
  }

  if (tableName === 'schedule_records') {
    return rows.filter((row) => row.status === 'published');
  }

  return rows;
};

class FakeQueryBuilder {
  constructor(tables, tableName, getSession = () => null) {
    this.tables = tables;
    this.tableName = tableName;
    this.getSession = getSession;
    this.filters = [];
    this.mode = 'select';
    this.singleMode = null;
    this.payload = null;
    this.conflictColumns = ['id'];
  }

  eq(column, value) {
    this.filters.push([column, value]);
    return this;
  }

  select() {
    return this;
  }

  single() {
    this.singleMode = 'single';
    return this;
  }

  maybeSingle() {
    this.singleMode = 'maybeSingle';
    return this;
  }

  upsert(row, options = {}) {
    this.mode = 'upsert';
    this.payload = row;
    this.conflictColumns = (options.onConflict ?? 'id').split(',');
    return this;
  }

  update(row) {
    this.mode = 'update';
    this.payload = row;
    return this;
  }

  delete() {
    this.mode = 'delete';
    return this;
  }

  matches(row) {
    return this.filters.every(([column, value]) => row[column] === value);
  }

  run() {
    const rows = this.tables[this.tableName];

    if (this.mode === 'update') {
      rows.forEach((row, index) => {
        if (this.matches(row)) {
          rows[index] = { ...row, ...clone(this.payload), updated_at: new Date().toISOString() };
        }
      });

      return { data: null, error: null };
    }

    if (this.mode === 'delete') {
      const remaining = rows.filter((row) => !this.matches(row));
      rows.length = 0;
      rows.push(...remaining);
      return { data: null, error: null };
    }

    if (this.mode === 'upsert') {
      const existingIndex = rows.findIndex((row) =>
        this.conflictColumns.every((column) => row[column] === this.payload[column])
      );
      const now = new Date().toISOString();

      if (existingIndex === -1) {
        const newRow = { id: crypto.randomUUID(), created_at: now, updated_at: now, ...clone(this.payload) };
        rows.push(newRow);
        return { data: newRow, error: null };
      }

      rows[existingIndex] = { ...rows[existingIndex], ...clone(this.payload), updated_at: now };
      return { data: rows[existingIndex], error: null };
    }

    const readable = this.tableName === 'employee_directory'
      ? this.tables.employees.map(({ id, org_id, location_id, name, roles, status }) => ({ id, org_id, location_id, name, roles, status }))
      : visibleRows(this.tables, this.tableName, this.getSession());
    const filtered = readable.filter((row) => this.matches(row)).map(clone);

    if (this.singleMode === 'single') {
      return filtered[0]
        ? { data: filtered[0], error: null }
        : { data: null, error: { message: `No row found in ${this.tableName}` } };
    }

    if (this.singleMode === 'maybeSingle') {
      return { data: filtered[0] ?? null, error: null };
    }

    return { data: filtered, error: null };
  }

  then(resolve, reject) {
    try {
      resolve(this.run());
    } catch (error) {
      reject?.(error);
    }
  }
}

export const createFakeSupabaseClient = () => {
  const tables = {
    organizations: [],
    employees: [],
    employee_availability: [],
    schedule_records: [],
    call_outs: [],
    memberships: [],
    // Registered empty (not seeded by default) rather than omitted, so
    // fetchOrgBundle's `.from('locations')`/`.from('employee_location_access')`
    // calls behave like a real migrated backend with none yet — an empty
    // result, not a missing-table error. This exercises AppState's
    // synthesize-one-implicit-location fallback the same way a real
    // single-location org does.
    locations: [],
    employee_location_access: [],
    membership_locations: [],
  };

  let session = null;
  const authListeners = new Set();

  const setSession = (nextSession) => {
    session = nextSession;
    authListeners.forEach((listener) => listener('SIGNED_IN', session));
  };

  const client = {
    __tables: tables,
    __setSession: setSession,

    from: (tableName) => new FakeQueryBuilder(tables, tableName, () => session),

    rpc: async (fnName, args) => {
      if (fnName === 'create_organization') {
        const orgId = crypto.randomUUID();
        const now = new Date().toISOString();

        tables.organizations.push({
          id: orgId,
          name: args.org_name,
          location_name: '',
          scheduler_name: '',
          publish_notifications: true,
          team_roles: ['Manager', 'Server', 'Host', 'Bartender', 'Cook'],
          additional_team_roles: [],
          week_starts_on: '',
          operating_hours: {},
          created_at: now,
          updated_at: now,
        });

        tables.memberships.push({
          id: crypto.randomUUID(),
          org_id: orgId,
          user_id: session?.user?.id ?? null,
          employee_id: null,
          account_role: 'owner',
          status: 'active',
          invited_email: session?.user?.email ?? '',
          accepted_at: now,
          created_at: now,
        });

        return { data: orgId, error: null };
      }

      // Mirrors migration 0014: counts each person's shifts at the org's
      // other (non-archived) locations whose real dates fall in the week.
      if (fnName === 'other_location_shift_counts') {
        const membership = tables.memberships.find((row) => row.user_id === session?.user?.id && row.status === 'active');

        if (!membership || !['owner', 'manager'].includes(membership.account_role)) {
          return { data: null, error: { message: 'Only owners and managers can see shift counts' } };
        }

        const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const toTime = (iso) => new Date(`${iso}T00:00:00Z`).getTime();
        const start = toTime(args.p_week_start);
        const end = toTime(args.p_week_end);
        const archived = new Set(tables.locations.filter((row) => row.is_archived).map((row) => row.id));
        const counts = {};

        tables.schedule_records
          .filter((row) => row.org_id === membership.org_id && row.location_id && row.location_id !== args.p_location_id && !archived.has(row.location_id))
          .forEach((row) => {
            const recordStart = toTime(row.start_date);
            const startDow = new Date(recordStart).getUTCDay();

            Object.entries(row.assignments ?? {}).forEach(([employeeId, byDay]) => {
              Object.entries(byDay ?? {}).forEach(([day, shifts]) => {
                const dow = DAY_NAMES.indexOf(day);
                const date = recordStart + (((dow - startDow + 7) % 7) * 86_400_000);

                if (dow !== -1 && date >= start && date <= end) {
                  counts[employeeId] = (counts[employeeId] ?? 0) + (shifts ?? []).length;
                }
              });
            });
          });

        return { data: Object.entries(counts).map(([employee_id, shift_count]) => ({ employee_id, shift_count })), error: null };
      }

      return { data: null, error: { message: `Unknown rpc ${fnName}` } };
    },

    functions: {
      invoke: async () => ({ data: { ok: true }, error: null }),
    },

    channel: () => ({
      on: () => channelSelf,
      subscribe: () => channelSelf,
    }),

    removeChannel: () => {},

    auth: {
      getSession: async () => ({ data: { session } }),
      onAuthStateChange: (callback) => {
        authListeners.add(callback);
        return { data: { subscription: { unsubscribe: () => authListeners.delete(callback) } } };
      },
      signInWithPassword: async () => ({ data: { session }, error: null }),
      signUp: async () => ({ data: { session, user: session?.user ?? null }, error: null }),
      signOut: async () => {
        setSession(null);
        return { error: null };
      },
      updateUser: async () => ({ data: { user: session?.user ?? null }, error: null }),
    },
  };

  // `channel()` needs to return the same chainable object from `.on()` so
  // `.on().on().on().subscribe()` (three tables) all resolve to one channel.
  const channelSelf = client.channel();

  return client;
};

// Seeds a fully-hydrated org (matching AppState.jsx's HYDRATE_FROM_SERVER
// shape) plus a signed-in session/membership, so a component wrapped in
// AuthProvider > AppStateProvider renders already-loaded data.
export const seedFakeSupabase = (client, { userId = 'test-user', orgId = 'test-org', settings = {}, employees = [], schedules = [], callOuts = [], accountRole = 'owner', employeeId = null } = {}) => {
  const now = new Date().toISOString();

  client.__tables.organizations.push({
    id: orgId,
    name: settings.businessName ?? 'ShiftSizzle',
    location_name: settings.locationName ?? '',
    publish_notifications: settings.publishNotifications ?? true,
    role_coverage: settings.roleCoverage ?? {},
    team_roles: settings.teamRoles ?? ['Manager', 'Server', 'Host', 'Bartender', 'Cook'],
    additional_team_roles: settings.additionalTeamRoles ?? [],
    week_starts_on: settings.weekStartsOn ?? '',
    operating_hours: settings.operatingHours ?? {},
    created_at: now,
    updated_at: now,
  });

  // One location, carrying the shift list and the other per-location
  // settings, named the way the app names one it has to make up itself.
  client.__tables.locations.push({
    id: `${orgId}-location`,
    org_id: orgId,
    name: settings.locationName || settings.businessName || 'Main location',
    address: '',
    shift_defs: settings.shiftDefs ?? shiftDefsFromNames(settings.shiftTypes ?? ['Open', 'Mid', 'Close'], settings.shiftTimes),
    team_roles: settings.teamRoles ?? ['Manager', 'Server', 'Host', 'Bartender', 'Cook'],
    week_starts_on: settings.weekStartsOn ?? '',
    operating_hours: settings.operatingHours ?? {},
    role_coverage: settings.roleCoverage ?? {},
    usual_shifts_per_week: settings.usualShiftsPerWeek ?? 5,
    is_archived: false,
    created_at: now,
    updated_at: now,
  });

  employees.forEach((employee) => {
    client.__tables.employees.push({
      id: employee.id,
      org_id: orgId,
      name: employee.name,
      title: employee.title ?? '',
      roles: employee.roles ?? [],
      contact: employee.contact ?? '',
      email: employee.email ?? '',
      shifts_per_week: employee.shiftsPerWeek ?? 5,
      status: employee.status ?? 'active',
      created_at: now,
      updated_at: now,
    });

    client.__tables.employee_availability.push({
      employee_id: employee.id,
      org_id: orgId,
      availability: employee.availability ?? {},
      updated_at: now,
    });
  });

  schedules.forEach((record) => {
    client.__tables.schedule_records.push({
      id: crypto.randomUUID(),
      org_id: orgId,
      week_label: record.weekLabel ?? '',
      start_date: record.startDate,
      end_date: record.endDate ?? '',
      role: record.role,
      status: record.status ?? 'draft',
      requirements: record.requirements ?? {},
      assignments: record.assignments ?? {},
      notes: record.notes ?? '',
      saved_at: record.savedAt ?? null,
      published_at: record.publishedAt ?? null,
      version: 1,
      created_at: now,
      updated_at: now,
    });
  });

  callOuts.forEach((callOut) => {
    client.__tables.call_outs.push({
      id: crypto.randomUUID(),
      org_id: orgId,
      week_start_date: callOut.weekStartDate,
      role: callOut.role,
      day: callOut.day,
      shift: callOut.shift,
      employee_id: callOut.employeeId,
      called_out_at: callOut.calledOutAt ?? now,
      resolved_via: callOut.resolvedVia ?? null,
      covered_by: callOut.coveredBy ?? null,
      created_at: now,
      updated_at: now,
    });
  });

  client.__tables.memberships.push({
    id: crypto.randomUUID(),
    org_id: orgId,
    user_id: userId,
    employee_id: employeeId,
    account_role: accountRole,
    status: 'active',
    invited_email: `${userId}@example.com`,
    accepted_at: now,
    created_at: now,
  });

  client.__setSession({
    user: { id: userId, email: `${userId}@example.com` },
    access_token: 'fake-access-token',
  });
};
