// A shift taken out of setup stays in the location's shift list, marked
// `removed: true` with its id, name and times. It is hidden from everything
// that chooses or builds (setup, Settings, the builder, the fill panel, new
// weeks, auto-fill, the AI), while past weeks keep its name and numbers.
import { describe, expect, it } from 'vitest';

import {
  appStateReducer,
  buildShiftDefs,
  getAllShiftDefs,
  getEligibleCandidates,
  getShiftDefs,
  getShiftName,
  getShiftTypes,
  getWeekTotals,
  MAX_SHIFTS,
  normalizeShiftDefs,
} from './AppState';
import { coverageByShiftId } from './setupTemplates';
import { requestAiSchedule } from './aiAssist';

const ALL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const open = Object.fromEntries(ALL_DAYS.map((day) => [day, { isOpen: true, openTime: '09:00', closeTime: '22:00' }]));
const everyShift = Object.fromEntries(ALL_DAYS.map((day) => [day, ['sh_open', 'sh_mid', 'sh_close']]));
const grid = (byShift) => Object.fromEntries(ALL_DAYS.map((day) => [day, { ...byShift }]));

const OPEN_MID_CLOSE = [
  { id: 'sh_open', name: 'Open', start: '07:00', end: '' },
  { id: 'sh_mid', name: 'Mid', start: '11:00', end: '' },
  { id: 'sh_close', name: 'Close', start: '16:00', end: '' },
];
const WITHOUT_MID = buildShiftDefs(
  [OPEN_MID_CLOSE[0], OPEN_MID_CLOSE[2]],
  OPEN_MID_CLOSE,
);

const person = (id, name, limit = 5) => ({
  id, name, roles: ['Server'], shiftsPerWeek: limit, status: 'active', availability: everyShift,
});

// Today is in the week of Monday 8 June 2026. The week of 1 June has ended
// and was saved with Mid on it; Mid has since been removed.
const TODAY = '2026-06-10';
const PAST_RECORD = {
  id: '2026-06-01__Server',
  locationId: 'loc-1',
  weekLabel: 'Jun 1 - Jun 7, 2026',
  startDate: '2026-06-01',
  endDate: '2026-06-07',
  role: 'Server',
  status: 'published',
  requirements: { Monday: { sh_open: 1, sh_mid: 1 }, Tuesday: { sh_mid: 1 } },
  assignments: { a: { Monday: ['sh_mid'] }, b: { Monday: ['sh_open'], Tuesday: ['sh_mid'] } },
};

const makeState = ({ shiftDefs = WITHOUT_MID, schedules = [PAST_RECORD], canvas = {} } = {}) => ({
  settings: {
    weekStartsOn: 'Monday',
    operatingHours: open,
    shiftDefs,
    teamRoles: ['Server'],
    roleCoverage: { Server: grid({ sh_open: 1, sh_mid: 1, sh_close: 1 }) },
  },
  employees: [person('a', 'Ana'), person('b', 'Ben'), person('c', 'Cy')],
  locations: [],
  currentLocationId: 'loc-1',
  otherLocationShifts: null,
  schedules,
  callOuts: [],
  schedule: {
    startDate: '2026-06-08',
    endDate: '2026-06-14',
    weekLabel: 'Jun 8 - Jun 14, 2026',
    hasUnsavedChanges: false,
    status: 'draft',
    roleRequirements: { Server: grid({ sh_open: 1, sh_close: 1 }) },
    assignments: { Server: {} },
    ...canvas,
  },
});

const shiftIdsUsed = (bucket = {}) => Object.values(bucket).flatMap((byDay) => Object.values(byDay ?? {}).flat());

describe('removing a shift', () => {
  it('keeps it in the list, marked removed, with its id, name and start time', () => {
    expect(WITHOUT_MID.map((def) => def.id)).toEqual(['sh_open', 'sh_close', 'sh_mid']);
    expect(WITHOUT_MID[2]).toEqual({ id: 'sh_mid', name: 'Mid', start: '11:00', end: '', removed: true });
    expect(getShiftTypes({ shiftDefs: WITHOUT_MID })).toEqual(['sh_open', 'sh_close']);
    expect(getAllShiftDefs({ shiftDefs: WITHOUT_MID }).map((def) => def.id)).toEqual(['sh_open', 'sh_close', 'sh_mid']);
  });

  it('keeps the flag through a save and reload', () => {
    // What comes back from locations.shift_defs is the same JSON.
    const reloaded = normalizeShiftDefs(JSON.parse(JSON.stringify(WITHOUT_MID)));

    expect(reloaded).toEqual(WITHOUT_MID);
  });

  it('hides it from new weeks but not from a past week', () => {
    let state = makeState();

    // A new week, built from today's setup: no Mid anywhere.
    state = appStateReducer(state, { type: 'SELECT_WEEK', payload: { startDate: '2026-06-15' } });
    Object.values(state.schedule.roleRequirements.Server).forEach((byShift) => {
      expect(Object.keys(byShift)).toEqual(['sh_open', 'sh_close']);
    });
    const future = getWeekTotals(state, '2026-06-15', { today: TODAY });
    expect(future.needed).toBe(14); // Open and Close, 7 days; Mid adds nothing

    // The past week still counts Mid and shows its saved name.
    const past = getWeekTotals(state, '2026-06-01', { today: TODAY });
    expect(past.needed).toBe(3);
    expect(past.filled).toBe(3);
    expect(getShiftName(state.settings, 'sh_mid')).toBe('Mid');
  });

  it('adds no spots to the current week', () => {
    // A draft for this week saved before Mid was removed still has Mid in it.
    const thisWeek = {
      ...PAST_RECORD,
      id: '2026-06-08__Server',
      weekLabel: 'Jun 8 - Jun 14, 2026',
      startDate: '2026-06-08',
      endDate: '2026-06-14',
      status: 'draft',
      requirements: { Monday: { sh_open: 1, sh_mid: 2 } },
      assignments: {},
    };
    const state = appStateReducer(makeState({ schedules: [thisWeek] }), { type: 'SELECT_WEEK', payload: { startDate: '2026-06-08' } });
    const totals = getWeekTotals(state, '2026-06-08', { today: TODAY });

    expect(totals.needed).toBe(1);
    expect(totals.spots).toBe(1);
  });

  it('keeps a past week\'s saved Mid when that week is saved again from the builder', () => {
    let state = makeState();
    state = appStateReducer(state, { type: 'SELECT_WEEK', payload: { startDate: '2026-06-01' } });
    // The builder shows only Open and Close…
    expect(Object.keys(state.schedule.roleRequirements.Server.Monday)).toEqual(['sh_open', 'sh_close']);
    // …and a change there, saved, keeps what was saved for Mid.
    state = appStateReducer(state, { type: 'UPDATE_REQUIREMENTS', payload: { role: 'Server', day: 'Wednesday', shift: 'sh_open', value: 2 } });
    state = { ...state, schedule: { ...state.schedule, hasUnsavedChanges: true } };
    state = appStateReducer(state, { type: 'SAVE_SCHEDULE_DRAFT' });
    expect(state.schedules).toHaveLength(1);
    const [saved] = state.schedules;
    expect(saved.requirements.Wednesday.sh_open).toBe(2);

    expect(saved.requirements.Monday.sh_mid).toBe(1);
    expect(saved.requirements.Tuesday.sh_mid).toBe(1);
    expect(saved.assignments.a.Monday).toEqual(['sh_mid']);
    expect(saved.assignments.b.Tuesday).toEqual(['sh_mid']);
  });

  it('keeps people\'s availability for it, so it links up again', () => {
    let state = makeState({ shiftDefs: OPEN_MID_CLOSE });
    state = appStateReducer(state, { type: 'UPDATE_SETTINGS', payload: { shiftDefs: WITHOUT_MID } });

    expect(state.employees[0].availability.Monday).toContain('sh_mid');
  });
});

describe('adding a removed shift back', () => {
  it('reuses its id and clears the flag (step 1 rule 2: same name at this location)', () => {
    const readded = buildShiftDefs(
      [{ id: 'sh_open', name: 'Open' }, { id: 'sh_close', name: 'Close' }, { name: 'Mid', start: '12:00' }],
      WITHOUT_MID,
    );

    expect(readded.map((def) => [def.id, def.name, Boolean(def.removed)])).toEqual([
      ['sh_open', 'Open', false], ['sh_close', 'Close', false], ['sh_mid', 'Mid', false],
    ]);
    expect(readded[2].start).toBe('12:00');
  });

  it('links the past week and availability up again', () => {
    let state = makeState();
    const readded = buildShiftDefs([...getShiftDefs(state.settings), { name: 'Mid' }], state.settings.shiftDefs);
    state = appStateReducer(state, { type: 'UPDATE_SETTINGS', payload: { shiftDefs: readded } });

    expect(getShiftTypes(state.settings)).toEqual(['sh_open', 'sh_close', 'sh_mid']);
    expect(state.employees[0].availability.Monday).toContain('sh_mid');
    expect(getWeekTotals(state, '2026-06-01', { today: TODAY }).needed).toBe(3);
  });

  it('prefers the shift in use when a removed one has the same name', () => {
    // Mid was removed, then Close was renamed to "Mid".
    const defs = normalizeShiftDefs([
      { id: 'sh_open', name: 'Open' },
      { id: 'sh_close', name: 'Mid' },
      { id: 'sh_mid', name: 'Mid', removed: true },
    ]);

    expect(defs.map((def) => def.id)).toEqual(['sh_open', 'sh_close', 'sh_mid']);
    expect(buildShiftDefs([{ name: 'Open' }, { name: 'Mid' }], defs).filter((def) => !def.removed).map((def) => def.id))
      .toEqual(['sh_open', 'sh_close']);
  });
});

describe('the limit of 5 shifts', () => {
  it('counts only shifts in use', () => {
    const defs = buildShiftDefs(
      ['A', 'B', 'C', 'D', 'E'].map((name) => ({ name })),
      [{ id: 'sh_x', name: 'Brunch' }, { id: 'sh_y', name: 'Late' }],
    );

    expect(defs).toHaveLength(7);
    expect(getShiftDefs({ shiftDefs: defs })).toHaveLength(MAX_SHIFTS);
  });

  it('falls back to the defaults when every shift is removed', () => {
    const defs = normalizeShiftDefs([{ id: 'sh_x', name: 'Brunch', removed: true }]);

    expect(getShiftTypes({ shiftDefs: defs })).toEqual(['sh_open', 'sh_mid', 'sh_close']);
    expect(getShiftName({ shiftDefs: defs }, 'sh_x')).toBe('Brunch');
  });
});

describe('auto-fill and the AI never use a removed shift', () => {
  it('auto-fill leaves it out even when the week still asks for it', () => {
    // A canvas that still has Mid needs on it (say, from before the removal).
    const state = makeState({ canvas: { roleRequirements: { Server: grid({ sh_open: 1, sh_mid: 2, sh_close: 1 }) } } });
    const filled = appStateReducer(state, { type: 'AUTO_BUILD_SCHEDULE', payload: { role: 'Server' } });
    const used = shiftIdsUsed(filled.schedule.assignments.Server);

    expect(used.length).toBeGreaterThan(0);
    expect(used).not.toContain('sh_mid');
  });

  it('the fill panel doesn\'t offer it', () => {
    const state = makeState();
    const ask = (shift) => getEligibleCandidates({ schedule: state.schedule, employees: state.employees, settings: state.settings, role: 'Server', day: 'Monday', shift });

    // Everyone still has Mid in their availability, but nobody is offered.
    expect(ask('sh_mid')).toEqual([]);
    expect(ask('sh_open').filter((candidate) => candidate.eligible)).toHaveLength(3);

    // Nor can a hand pick add it.
    const picked = appStateReducer(state, { type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'a', role: 'Server', day: 'Monday', shift: 'sh_mid' } });
    expect(picked).toBe(state);
  });

  it('the AI\'s picks for it are dropped', async () => {
    const supabase = {
      functions: {
        invoke: async () => ({
          data: { draft: { assignments: [
            { employee_id: 'a', day: 'Monday', shift: 'Mid' },
            { employee_id: 'b', day: 'Monday', shift: 'Open' },
          ] } },
          error: null,
        }),
      },
    };
    const result = await requestAiSchedule(supabase, {}, { shiftDefs: WITHOUT_MID });

    expect(result.assignments).toEqual([{ employeeId: 'b', day: 'Monday', shift: 'sh_open' }]);

    // And if one got through, applying it refuses it.
    const applied = appStateReducer(makeState(), {
      type: 'APPLY_ROLE_ASSIGNMENTS',
      payload: { role: 'Server', picks: [{ employeeId: 'a', day: 'Monday', shift: 'sh_mid' }, { employeeId: 'b', day: 'Monday', shift: 'sh_open' }] },
    });
    expect(shiftIdsUsed(applied.schedule.assignments.Server)).toEqual(['sh_open']);
  });

  it('templates and the setup assistant don\'t put people on it', () => {
    expect(coverageByShiftId({ Server: { Mid: 2, Open: 1 } }, WITHOUT_MID)).toEqual({ Server: { sh_open: 1 } });
  });
});
