import { describe, expect, it } from 'vitest';

import {
  appStateReducer,
  describeLimitWarning,
  getEligibleCandidates,
  getOpenDays,
  getPeopleOverLimit,
  getWeekDays,
  getWeekTotals,
} from './AppState';

const ALL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const open = (days = ALL_DAYS) => Object.fromEntries(ALL_DAYS.map((day) => [day, days.includes(day)
  ? { isOpen: true, openTime: '09:00', closeTime: '17:00' }
  : { isOpen: false, openTime: '', closeTime: '' }]));
const everyShift = (shifts) => Object.fromEntries(ALL_DAYS.map((day) => [day, [...shifts]]));
const grid = (byShift, days = ALL_DAYS) => Object.fromEntries(ALL_DAYS.map((day) => [day, days.includes(day) ? { ...byShift } : {}]));
const shiftDefs = (ids) => ids.map((id) => ({ id, name: id, start: '', end: '' }));

const person = (id, name, { roles = ['Server'], limit = 5, availability = everyShift(['sh_open', 'sh_close']) } = {}) => ({
  id, name, roles, shiftsPerWeek: limit, status: 'active', availability,
});

// A state with the week of Monday 1 June 2026 on the canvas.
const makeState = ({
  employees,
  needs = grid({ sh_open: 1 }),
  shifts = ['sh_open', 'sh_close'],
  days = ALL_DAYS,
  weekStartsOn = 'Monday',
  assignments = {},
  schedules = [],
  otherLocationShifts = null,
  role = 'Server',
} = {}) => ({
  settings: { weekStartsOn, operatingHours: open(days), shiftDefs: shiftDefs(shifts), teamRoles: [role], roleCoverage: {} },
  employees,
  locations: [],
  currentLocationId: 'loc-1',
  otherLocationShifts,
  schedules,
  callOuts: [],
  schedule: {
    startDate: '2026-06-01',
    endDate: '2026-06-07',
    weekLabel: 'Jun 1 - Jun 7, 2026',
    hasUnsavedChanges: false,
    status: 'draft',
    roleRequirements: { [role]: needs },
    assignments: { [role]: assignments },
  },
});

const autoFill = (state, role = 'Server') => appStateReducer(state, { type: 'AUTO_BUILD_SCHEDULE', payload: { role } }).schedule.assignments[role];
const shiftsOn = (bucket, day) => Object.values(bucket).reduce((total, byDay) => total + (byDay?.[day] ?? []).length, 0);
const shiftsFor = (bucket, id) => Object.values(bucket[id] ?? {}).reduce((total, list) => total + list.length, 0);

describe('week order', () => {
  it('starts the week on the day chosen in Settings', () => {
    expect(getWeekDays('Wednesday')).toEqual(['Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday', 'Monday', 'Tuesday']);
    expect(getWeekDays('Monday')[6]).toBe('Sunday');
    expect(getWeekDays('')[0]).toBe('Sunday');
  });

  it('lists open days in week order, not Sunday first', () => {
    expect(getOpenDays({ weekStartsOn: 'Monday', operatingHours: open(['Sunday', 'Monday', 'Saturday']) }))
      .toEqual(['Monday', 'Saturday', 'Sunday']);
  });
});

describe('getWeekTotals: one set of numbers', () => {
  it('never counts filled above the number needed', () => {
    const state = makeState({
      employees: [person('a', 'Ana'), person('b', 'Ben'), person('c', 'Cy')],
      needs: grid({ sh_open: 1 }, ['Monday', 'Tuesday']),
      days: ['Monday', 'Tuesday'],
      assignments: { a: { Monday: ['sh_open'] }, b: { Monday: ['sh_open'] }, c: { Monday: ['sh_open'] } },
    });
    const totals = getWeekTotals(state, '2026-06-01', { today: '2026-06-01' });

    expect(totals).toMatchObject({ needed: 2, filled: 1, spots: 1, assigned: 3 });
    expect(totals.byDay.map((entry) => [entry.day, entry.filled, entry.spots])).toEqual([['Monday', 1, 0], ['Tuesday', 0, 1]]);
    expect(totals.byRole.Server).toMatchObject({ needed: 2, filled: 1, spots: 1, firstSpotDay: 'Tuesday' });
  });

  it('counts a past week as it was saved, so closing a day or removing a shift later does not rewrite it', () => {
    const saved = {
      id: '2026-05-25__Server', locationId: 'loc-1', startDate: '2026-05-25', endDate: '2026-05-31', role: 'Server', status: 'published',
      requirements: { Monday: { sh_open: 2, sh_gone: 1 }, Tuesday: { sh_open: 1 } },
      assignments: { a: { Monday: ['sh_open', 'sh_gone'] } },
    };
    // Today the business is closed on Mondays and sh_gone no longer exists.
    const state = makeState({ employees: [person('a', 'Ana')], days: ['Tuesday'], schedules: [saved] });
    const totals = getWeekTotals(state, '2026-05-25', { today: '2026-06-03' });

    expect(totals.source).toBe('saved');
    expect(totals).toMatchObject({ needed: 4, filled: 2, spots: 2 });
    expect(totals.byDay.map((entry) => entry.day)).toEqual(['Monday', 'Tuesday']);
  });

  it('counts this week from today\'s setup', () => {
    const state = makeState({ employees: [person('a', 'Ana')], needs: grid({ sh_open: 1 }), days: ['Monday'] });
    expect(getWeekTotals(state, '2026-06-01', { today: '2026-06-03' })).toMatchObject({ source: 'setup', needed: 1, spots: 1 });
  });

  it('only counts the current location\'s saved weeks', () => {
    const state = makeState({
      employees: [person('a', 'Ana')],
      schedules: [{ id: 'x', locationId: 'loc-2', startDate: '2026-05-25', endDate: '2026-05-31', role: 'Server', status: 'published', requirements: { Monday: { sh_open: 9 } }, assignments: {} }],
    });
    expect(getWeekTotals(state, '2026-05-25', { today: '2026-06-03' }).needed).toBe(0);
  });
});

describe('second shifts', () => {
  const state = makeState({
    employees: [person('a', 'Ana')],
    needs: grid({ sh_open: 1, sh_close: 1 }, ['Monday']),
    days: ['Monday'],
    assignments: { a: { Monday: ['sh_open'] } },
  });

  it('allows a different shift the same day by hand, and flags it as a second shift', () => {
    const [candidate] = getEligibleCandidates({ schedule: state.schedule, employees: state.employees, settings: state.settings, role: 'Server', day: 'Monday', shift: 'sh_close' });
    expect(candidate).toMatchObject({ eligible: true, isSecondShift: true });

    const next = appStateReducer(state, { type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'a', role: 'Server', day: 'Monday', shift: 'sh_close' } });
    expect(next.schedule.assignments.Server.a.Monday).toEqual(['sh_open', 'sh_close']);
  });

  it('still blocks the same shift twice on one day under another role', () => {
    const twoRoles = {
      ...state,
      employees: [person('a', 'Ana', { roles: ['Server', 'Host'] })],
      settings: { ...state.settings, teamRoles: ['Server', 'Host'] },
      schedule: { ...state.schedule, assignments: { Server: { a: { Monday: ['sh_open'] } }, Host: {} } },
    };
    const next = appStateReducer(twoRoles, { type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'a', role: 'Host', day: 'Monday', shift: 'sh_open' } });
    expect(next).toBe(twoRoles);
  });

  it('is never added by auto-fill or the AI draft', () => {
    const empty = { ...state, schedule: { ...state.schedule, assignments: { Server: {} } } };
    expect(autoFill(empty).a.Monday).toHaveLength(1);

    const drafted = appStateReducer(empty, {
      type: 'APPLY_ROLE_ASSIGNMENTS',
      payload: { role: 'Server', picks: [{ employeeId: 'a', day: 'Monday', shift: 'sh_open' }, { employeeId: 'a', day: 'Monday', shift: 'sh_close' }] },
    });
    expect(drafted.schedule.assignments.Server.a.Monday).toEqual(['sh_open']);
  });
});

describe('weekly limits warn and never block', () => {
  it('words the warning with the count, and more strongly for a limit of 0', () => {
    expect(describeLimitWarning('Maria Lopez', 6, 5)).toBe('Maria would be on 6 of 5 shifts this week');
    expect(describeLimitWarning('Sam', 1, 0)).toBe('Sam is set to 0 shifts a week');
  });

  it('lets a manager pick someone over their limit, with the warning', () => {
    const state = makeState({
      employees: [person('m', 'Maria', { limit: 1 }), person('s', 'Sam', { limit: 0 })],
      needs: grid({ sh_open: 1 }, ['Monday', 'Tuesday']),
      days: ['Monday', 'Tuesday'],
      assignments: { m: { Monday: ['sh_open'] } },
    });
    const candidates = getEligibleCandidates({ schedule: state.schedule, employees: state.employees, settings: state.settings, role: 'Server', day: 'Tuesday', shift: 'sh_open' });

    expect(candidates.map((entry) => [entry.employee.name, entry.eligible, entry.limitWarning])).toEqual([
      ['Sam', true, 'Sam is set to 0 shifts a week'],
      ['Maria', true, 'Maria would be on 2 of 1 shifts this week'],
    ]);

    const next = appStateReducer(state, { type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'm', role: 'Server', day: 'Tuesday', shift: 'sh_open' } });
    expect(next.schedule.assignments.Server.m.Tuesday).toEqual(['sh_open']);
    expect(getPeopleOverLimit(next).map((entry) => [entry.employee.name, entry.assigned, entry.limit])).toEqual([['Maria', 2, 1]]);
  });

  it('keeps auto-fill within each limit, and never schedules a limit of 0', () => {
    const state = makeState({
      employees: [person('m', 'Maria', { limit: 2 }), person('s', 'Sam', { limit: 0 })],
      needs: grid({ sh_open: 1 }),
    });
    const filled = autoFill(state);

    expect(shiftsFor(filled, 'm')).toBe(2);
    expect(shiftsFor(filled, 's')).toBe(0);
  });

  it('counts shifts at other locations', () => {
    const state = makeState({
      employees: [person('m', 'Maria', { limit: 3 })],
      needs: grid({ sh_open: 1 }),
      otherLocationShifts: { locationId: 'loc-1', startDate: '2026-06-01', counts: { m: 2 } },
    });

    expect(shiftsFor(autoFill(state), 'm')).toBe(1);

    const [candidate] = getEligibleCandidates({ schedule: state.schedule, employees: state.employees, settings: state.settings, role: 'Server', day: 'Monday', shift: 'sh_open', otherLocationCounts: { m: 3 } });
    expect(candidate.limitWarning).toBe('Maria would be on 4 of 3 shifts this week');

    // Counts loaded for another week or location are ignored.
    const stale = { ...state, otherLocationShifts: { locationId: 'loc-1', startDate: '2026-05-25', counts: { m: 3 } } };
    expect(shiftsFor(autoFill(stale), 'm')).toBe(3);
  });
});

describe('auto-fill spreads across the week', () => {
  // Three people at 3 shifts each (9 shifts) for a week needing 14: one
  // opener and one closer every day.
  const state = makeState({
    employees: [person('a', 'Ana', { limit: 3 }), person('b', 'Ben', { limit: 3 }), person('c', 'Cy', { limit: 3 })],
    needs: grid({ sh_open: 1, sh_close: 1 }),
  });

  it('leaves no day empty while another is full', () => {
    const filled = autoFill(state);
    const perDay = getWeekDays('Monday').map((day) => shiftsOn(filled, day));

    expect(perDay.reduce((a, b) => a + b, 0)).toBe(9);
    expect(Math.min(...perDay)).toBeGreaterThanOrEqual(1);
    expect(Math.max(...perDay) - Math.min(...perDay)).toBeLessThanOrEqual(1);
    expect(shiftsOn(filled, 'Friday')).toBeGreaterThan(0);
    expect(shiftsOn(filled, 'Saturday')).toBeGreaterThan(0);
  });

  it('gives the same week every time for the same inputs', () => {
    expect(autoFill(state)).toEqual(autoFill(state));
    expect(autoFill(state)).toEqual(autoFill(JSON.parse(JSON.stringify(state))));
  });

  it('respects availability and one shift a day', () => {
    const onlyWeekends = makeState({
      employees: [
        person('a', 'Ana', { limit: 5, availability: { Saturday: ['sh_open'], Sunday: ['sh_open'] } }),
        person('b', 'Ben', { limit: 5 }),
      ],
      needs: grid({ sh_open: 1, sh_close: 1 }),
    });
    const filled = autoFill(onlyWeekends);

    expect(Object.keys(filled.a ?? {}).filter((day) => filled.a[day].length).sort()).toEqual(['Saturday', 'Sunday']);
    ALL_DAYS.forEach((day) => {
      expect((filled.b[day] ?? []).length).toBeLessThanOrEqual(1);
    });
  });
});
