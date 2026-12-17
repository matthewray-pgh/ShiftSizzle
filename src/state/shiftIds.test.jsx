// Step 1 of the redesign: shifts are identified by id, renaming one keeps
// every schedule attached, a second shift on the same day is allowed only
// by hand (and flagged), and staff sessions load a roster without contact
// details.
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AppStateProvider,
  formatShiftLabel,
  getEligibleCandidates,
  getSecondShifts,
  useAppState,
} from './AppState';
import { AuthProvider } from './AuthState';

vi.mock('../lib/supabaseClient', async () => {
  const { createFakeSupabaseClient } = await import('../test/fakeSupabaseClient');
  return { supabase: createFakeSupabaseClient() };
});

const { supabase } = await import('../lib/supabaseClient');
const { seedFakeSupabase } = await import('../test/fakeSupabaseClient');
const { fetchOrgBundle } = await import('./supabaseSync');

const SHIFT_DEFS = [
  { id: 'sh_am', name: 'Open', start: '09:00', end: '' },
  { id: 'sh_pm', name: 'Close', start: '16:00', end: '22:00' },
];

const mondayOnly = Object.fromEntries(
  ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((day) => [
    day,
    { isOpen: day === 'Monday', openTime: day === 'Monday' ? '09:00' : '', closeTime: day === 'Monday' ? '22:00' : '' },
  ]),
);

const availableMonday = (shifts) => ({ Monday: shifts });

let api;

const Harness = () => {
  const context = useAppState();
  api = context;
  const { state } = context;

  return state.isHydrated ? <pre data-testid="assignments">{JSON.stringify(state.schedule.assignments)}</pre> : null;
};

const renderHarness = async (seed) => {
  seedFakeSupabase(supabase, {
    settings: {
      shiftDefs: SHIFT_DEFS,
      teamRoles: ['Manager', 'Server'],
      weekStartsOn: 'Sunday',
      operatingHours: mondayOnly,
      roleCoverage: { Manager: { Monday: { sh_am: 1 } }, Server: { Monday: { sh_pm: 1 } } },
    },
    ...seed,
  });

  render(
    <AuthProvider>
      <AppStateProvider>
        <Harness />
      </AppStateProvider>
    </AuthProvider>,
  );

  await screen.findByTestId('assignments');
};

const assignments = () => JSON.parse(screen.getByTestId('assignments').textContent);
const dispatch = (action) => act(() => api.dispatch(action));

beforeEach(() => {
  Object.values(supabase.__tables).forEach((rows) => {
    rows.length = 0;
  });
  supabase.__setSession(null);
  window.localStorage.clear();
});

describe('second shifts on the same day', () => {
  const employees = [
    { id: 'e1', name: 'Jen', roles: ['Manager', 'Server'], shiftsPerWeek: 5, availability: availableMonday(['sh_am', 'sh_pm']) },
    { id: 'e2', name: 'Ava', roles: ['Server'], shiftsPerWeek: 5, availability: availableMonday(['sh_pm']) },
  ];

  it('lets a manager pick someone for a second, different shift that day', async () => {
    await renderHarness({ employees });

    dispatch({ type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'e1', role: 'Manager', day: 'Monday', shift: 'sh_am' } });
    dispatch({ type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'e1', role: 'Server', day: 'Monday', shift: 'sh_pm' } });

    expect(assignments().Manager.e1.Monday).toEqual(['sh_am']);
    expect(assignments().Server.e1.Monday).toEqual(['sh_pm']);
    expect(getSecondShifts(api.state.schedule.assignments)).toEqual([
      { employeeId: 'e1', day: 'Monday', shifts: [{ role: 'Manager', shift: 'sh_am' }, { role: 'Server', shift: 'sh_pm' }] },
    ]);
  });

  it('still refuses the same shift under two roles, since that is the same time', async () => {
    await renderHarness({
      employees: [{ ...employees[0], availability: availableMonday(['sh_am']) }],
    });

    dispatch({ type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'e1', role: 'Manager', day: 'Monday', shift: 'sh_am' } });
    dispatch({ type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'e1', role: 'Server', day: 'Monday', shift: 'sh_am' } });

    expect(assignments().Server.e1.Monday).toEqual([]);
  });

  it('flags a second shift in the pick list without blocking it', async () => {
    await renderHarness({ employees });

    dispatch({ type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'e1', role: 'Manager', day: 'Monday', shift: 'sh_am' } });

    const candidates = getEligibleCandidates({
      schedule: api.state.schedule,
      employees: api.state.employees,
      settings: api.state.settings,
      role: 'Server',
      day: 'Monday',
      shift: 'sh_pm',
    });
    const jen = candidates.find((candidate) => candidate.employee.id === 'e1');
    const ava = candidates.find((candidate) => candidate.employee.id === 'e2');

    expect(jen).toMatchObject({ eligible: true, isSecondShift: true });
    expect(ava).toMatchObject({ eligible: true, isSecondShift: false });
  });

  it('never gives anyone a second shift when auto-building', async () => {
    await renderHarness({ employees });

    dispatch({ type: 'AUTO_BUILD_SCHEDULE', payload: { role: 'Manager' } });
    dispatch({ type: 'AUTO_BUILD_SCHEDULE', payload: { role: 'Server' } });

    expect(assignments().Manager.e1.Monday).toEqual(['sh_am']);
    expect(assignments().Server.e1.Monday).toEqual([]);
    expect(assignments().Server.e2.Monday).toEqual(['sh_pm']);
    expect(getSecondShifts(api.state.schedule.assignments)).toEqual([]);
  });

  it('drops AI picks that would give someone a second shift', async () => {
    await renderHarness({ employees });

    dispatch({ type: 'TOGGLE_ASSIGNMENT', payload: { employeeId: 'e1', role: 'Manager', day: 'Monday', shift: 'sh_am' } });
    dispatch({
      type: 'APPLY_ROLE_ASSIGNMENTS',
      payload: {
        role: 'Server',
        picks: [
          { employeeId: 'e1', day: 'Monday', shift: 'sh_pm' },
          { employeeId: 'e2', day: 'Monday', shift: 'sh_pm' },
        ],
      },
    });

    expect(assignments().Server.e1.Monday).toEqual([]);
    expect(assignments().Server.e2.Monday).toEqual(['sh_pm']);
  });
});

describe('renaming a shift', () => {
  it('keeps every assignment and shows the new name, past weeks included', async () => {
    await renderHarness({
      employees: [{ id: 'e1', name: 'Jen', roles: ['Manager'], shiftsPerWeek: 5, availability: availableMonday(['sh_am']) }],
      schedules: [{
        startDate: '2026-05-24',
        endDate: '2026-05-30',
        role: 'Manager',
        status: 'published',
        requirements: { Monday: { sh_am: 1 } },
        assignments: { e1: { Monday: ['sh_am'] } },
      }],
    });
    dispatch({ type: 'SELECT_WEEK', payload: { startDate: '2026-05-24' } });
    expect(assignments().Manager.e1.Monday).toEqual(['sh_am']);

    dispatch({
      type: 'UPDATE_SETTINGS',
      payload: { shiftDefs: [{ ...SHIFT_DEFS[0], name: 'Breakfast' }, SHIFT_DEFS[1]] },
    });

    expect(assignments().Manager.e1.Monday).toEqual(['sh_am']);
    expect(api.state.schedules[0].assignments.e1.Monday).toEqual(['sh_am']);
    expect(formatShiftLabel(api.state.settings, 'sh_am')).toBe('Breakfast · 9a');
    expect(api.state.locations[0].shiftDefs[0]).toEqual({ id: 'sh_am', name: 'Breakfast', start: '09:00', end: '' });
  });
});

describe('what a staff session loads', () => {
  const roster = [
    { id: 'e1', name: 'Jen', title: 'GM', roles: ['Manager'], contact: '555-0101', email: 'jen@example.com', availability: availableMonday(['sh_am']) },
    { id: 'e2', name: 'Ava', title: 'Server', roles: ['Server'], contact: '555-0102', email: 'ava@example.com', availability: availableMonday(['sh_pm']) },
  ];

  it('gives staff coworkers\' names and roles but not their phone, email or availability', async () => {
    seedFakeSupabase(supabase, { settings: { shiftDefs: SHIFT_DEFS }, employees: roster, accountRole: 'staff', employeeId: 'e2' });

    const bundle = await fetchOrgBundle('test-org', { canSeeContacts: false });
    const jen = bundle.employees.find((employee) => employee.id === 'e1');
    const ava = bundle.employees.find((employee) => employee.id === 'e2');

    expect(jen).toMatchObject({ name: 'Jen', roles: ['Manager'], contact: '', email: '', title: '' });
    expect(jen.availability).toEqual({});
    expect(ava).toMatchObject({ contact: '555-0102', email: 'ava@example.com', availability: availableMonday(['sh_pm']) });
  });

  it('loads the full roster for owners and managers', async () => {
    seedFakeSupabase(supabase, { settings: { shiftDefs: SHIFT_DEFS }, employees: roster, accountRole: 'manager' });

    const bundle = await fetchOrgBundle('test-org');

    expect(bundle.employees.find((employee) => employee.id === 'e1')).toMatchObject({ contact: '555-0101', email: 'jen@example.com' });
  });

  it('reads and writes shift definitions on the location', async () => {
    seedFakeSupabase(supabase, { settings: { shiftDefs: SHIFT_DEFS } });

    const bundle = await fetchOrgBundle('test-org');
    expect(bundle.locations[0].shiftDefs).toEqual(SHIFT_DEFS);
    expect(bundle.settings).not.toHaveProperty('shiftTypes');
  });
});

describe('a staff session in the app', () => {
  it('hydrates without errors and keeps the staff member\'s own availability', async () => {
    await renderHarness({
      employees: [
        { id: 'e1', name: 'Jen', roles: ['Manager'], contact: '555-0101', availability: availableMonday(['sh_am']) },
        { id: 'e2', name: 'Ava', roles: ['Server'], contact: '555-0102', availability: availableMonday(['sh_pm']) },
      ],
      accountRole: 'staff',
      employeeId: 'e2',
    });

    await waitFor(() => expect(api.state.employees).toHaveLength(2));
    expect(api.state.employees.find((employee) => employee.id === 'e1').contact).toBe('');
    expect(api.state.employees.find((employee) => employee.id === 'e2').availability.Monday).toEqual(['sh_pm']);
  });
});
