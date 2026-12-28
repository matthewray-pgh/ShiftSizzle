import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AppStateProvider, DAYS, DEFAULT_SHIFT_DEFS, getCurrentWeekStartDate, useAppState } from '../../state/AppState';
import { AuthProvider } from '../../state/AuthState';
import { readSetupProgress } from '../../state/setupProgress';
import { HydrationGate } from '../../test/renderView';
import { seedFakeSupabase } from '../../test/fakeSupabaseClient';
import { SetupWizard } from './SetupWizard';

const mockRequestAiSetup = vi.fn();

vi.mock('../../state/aiAssist', async () => {
  const actual = await vi.importActual('../../state/aiAssist');
  return { ...actual, requestAiSetup: (...args) => mockRequestAiSetup(...args) };
});

vi.mock('../../lib/supabaseClient', async () => {
  const { createFakeSupabaseClient } = await import('../../test/fakeSupabaseClient');
  return { supabase: createFakeSupabaseClient() };
});

const { supabase } = await import('../../lib/supabaseClient');

const resetFakeSupabase = () => {
  Object.values(supabase.__tables).forEach((rows) => {
    rows.length = 0;
  });
  supabase.__setSession(null);
};

// The latest app state, so tests can check what the wizard saved.
let latest = null;
const StateProbe = () => {
  latest = useAppState().state;
  return null;
};

const openHours = (openTime = '09:00', closeTime = '17:00', closed = []) =>
  Object.fromEntries(DAYS.map((day) => [day, closed.includes(day)
    ? { isOpen: false, openTime: '', closeTime: '' }
    : { isOpen: true, openTime, closeTime }]));

// A brand-new account: no hours, the untouched default shifts, nobody on
// the team.
const FRESH = { employees: [], settings: { shiftDefs: DEFAULT_SHIFT_DEFS, teamRoles: ['Manager', 'Server', 'Host', 'Bartender', 'Cook'] } };

// A business that's already set up: open every day, two named shifts, one
// server on each.
const SET_UP = {
  settings: {
    businessName: 'Test Diner',
    weekStartsOn: 'Monday',
    teamRoles: ['Server', 'Cook'],
    shiftDefs: [
      { id: 'sh_open', name: 'Breakfast', start: '07:00', end: '' },
      { id: 'sh_close', name: 'Dinner', start: '16:00', end: '' },
    ],
    operatingHours: openHours(),
    roleCoverage: { Server: Object.fromEntries(DAYS.map((day) => [day, { sh_open: 1, sh_close: 1 }])) },
  },
  employees: [{ id: 'e1', name: 'Maria Lopez', roles: ['Server'], shiftsPerWeek: 4, status: 'active' }],
};

const renderWizard = async (seed = FRESH, entry = '/setup') => {
  seedFakeSupabase(supabase, { employeeId: null, ...seed });
  const view = render(
    <MemoryRouter initialEntries={[entry]}>
      <AuthProvider>
        <AppStateProvider>
          <HydrationGate>
            <StateProbe />
            <Routes>
              <Route path="/setup" element={<SetupWizard />} />
              <Route path="/" element={<div><h1>Home page</h1><Link to="/setup">Continue setup</Link></div>} />
              <Route path="/more" element={<div><h1>More page</h1><Link to="/setup?from=more">Guided setup</Link></div>} />
              <Route path="/team" element={<h1>Team page</h1>} />
            </Routes>
          </HydrationGate>
        </AppStateProvider>
      </AuthProvider>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { level: 1 });
  return view;
};

const click = (name) => fireEvent.click(screen.getByRole('button', { name }));
const heading = (name) => screen.findByRole('heading', { level: 1, name });
const progress = () => readSetupProgress('test-org', latest.currentLocationId);

// Business step: name the business, pick a type, Continue.
const startWith = async (typeName = /Full-service restaurant/) => {
  fireEvent.change(screen.getByLabelText('Business name'), { target: { value: 'Test Diner' } });
  fireEvent.click(screen.getByRole('radio', { name: typeName }));
  click('Continue');
  await heading('When are you open?');
};

const toShifts = async () => {
  click('These hours look right');
  await heading('Name your shifts');
};

const toTeam = async () => {
  click('Continue');
  await heading("Who's on your team?");
};

const addPerson = (name, { limit } = {}) => {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: name } });
  if (limit !== undefined) {
    const group = screen.getByRole('group', { name: 'Shifts per week for this person' });
    const current = Number(within(group).getByRole('status').textContent);
    for (let n = current; n > limit; n -= 1) fireEvent.click(within(group).getByRole('button', { name: /Fewer/ }));
    for (let n = current; n < limit; n += 1) fireEvent.click(within(group).getByRole('button', { name: /More/ }));
  }
  click(`Add ${name}`);
};

beforeEach(() => {
  mockRequestAiSetup.mockReset();
  resetFakeSupabase();
  window.localStorage.clear();
  latest = null;
});

describe('SetupWizard: the four steps', () => {
  it('walks Business, Hours, Shifts and Team, then shows the first draft and goes Home', async () => {
    await renderWizard();

    expect(screen.getByText('Step 1 of 4')).toBeInTheDocument();
    // Nothing is chosen yet, so Continue waits.
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    // All six business types, with "Something else" last.
    const types = within(screen.getByRole('radiogroup', { name: 'What kind of business is it?' })).getAllByRole('radio');
    expect(types).toHaveLength(7);
    expect(types[6]).toHaveTextContent('Something else');

    await startWith();
    expect(screen.getByText('Step 2 of 4')).toBeInTheDocument();
    expect(screen.getByText('Monday to Friday')).toBeInTheDocument();
    expect(screen.getByText('11:00 AM – 10:00 PM')).toBeInTheDocument();
    expect(screen.getByText('Saturday and Sunday')).toBeInTheDocument();

    await toShifts();
    expect(screen.getByLabelText('Name of shift 1')).toHaveValue('Opening');
    expect(screen.getByLabelText('Name of shift 2')).toHaveValue('Midday');
    expect(screen.getByLabelText('Name of shift 3')).toHaveValue('Closing');
    expect(screen.getByText('35 shifts a week.')).toBeInTheDocument();
    // No end time is asked for.
    expect(screen.queryByText(/ends/i)).not.toBeInTheDocument();

    await toTeam();
    addPerson('Maria');
    click('Draft my first week');

    await heading('Your first draft is ready');
    expect(screen.getByText('Nothing is sent to your team until you publish.')).toBeInTheDocument();
    expect(screen.queryByText(/open shift/i)).not.toBeInTheDocument();

    click('Continue with this draft');
    await heading('Home page');
    expect(progress().finished).toBe(true);
  });

  it('gives the template shifts the same ids create_location uses', async () => {
    await renderWizard();
    await startWith();

    expect(latest.settings.shiftDefs.map((def) => [def.name, def.id])).toEqual([
      ['Opening', 'sh_open'], ['Midday', 'sh_mid'], ['Closing', 'sh_close'],
    ]);
  });
});

describe('SetupWizard: Shifts step', () => {
  it('renames, adds up to five, removes, and saves with the right ids', async () => {
    await renderWizard(SET_UP, '/setup?step=shifts');
    await heading('Name your shifts');

    fireEvent.change(screen.getByLabelText('Name of shift 1'), { target: { value: 'Brunch' } });
    click('+ Add a shift');
    fireEvent.change(screen.getByLabelText('Name of shift 3'), { target: { value: 'Late' } });
    click('+ Add a shift');
    click('+ Add a shift');
    fireEvent.change(screen.getByLabelText('Name of shift 4'), { target: { value: 'Four' } });
    fireEvent.change(screen.getByLabelText('Name of shift 5'), { target: { value: 'Five' } });

    // Five is the most.
    expect(screen.queryByRole('button', { name: '+ Add a shift' })).not.toBeInTheDocument();
    expect(screen.getByText('You can have up to 5 shifts.')).toBeInTheDocument();

    click('Remove Five');
    click('Remove Four');
    expect(screen.getByRole('button', { name: '+ Add a shift' })).toBeInTheDocument();

    await toTeam();
    const defs = latest.settings.shiftDefs;
    expect(defs.map((def) => def.name)).toEqual(['Brunch', 'Dinner', 'Late']);
    // A renamed shift keeps its id; a new one gets a new one.
    expect(defs[0].id).toBe('sh_open');
    expect(defs[1].id).toBe('sh_close');
    expect(defs[2].id).not.toMatch(/^sh_(open|close)$/);
    expect(defs[2].end).toBe('');
  });

  it('hides removed shifts, leaves them out of the limit of 5, and gives one its id back when named again', async () => {
    const removed = [
      { id: 'sh_brunch', name: 'Brunch', start: '10:00', end: '', removed: true },
      { id: 'sh_late', name: 'Late', start: '22:00', end: '', removed: true },
      { id: 'sh_prep', name: 'Prep', start: '', end: '', removed: true },
    ];
    await renderWizard({ ...SET_UP, settings: { ...SET_UP.settings, shiftDefs: [...SET_UP.settings.shiftDefs, ...removed] } }, '/setup?step=shifts');
    await heading('Name your shifts');

    // Only Breakfast and Dinner are listed; three more fit before the limit.
    expect(screen.getByLabelText('Name of shift 1')).toHaveValue('Breakfast');
    expect(screen.getByLabelText('Name of shift 2')).toHaveValue('Dinner');
    expect(screen.queryByLabelText('Name of shift 3')).not.toBeInTheDocument();
    click('+ Add a shift');
    click('+ Add a shift');
    click('+ Add a shift');
    expect(screen.getByText('You can have up to 5 shifts.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name of shift 3'), { target: { value: 'Late' } });
    fireEvent.change(screen.getByLabelText('Name of shift 4'), { target: { value: 'Four' } });
    fireEvent.change(screen.getByLabelText('Name of shift 5'), { target: { value: 'Five' } });
    click('Remove Dinner');

    await toTeam();
    const defs = latest.settings.shiftDefs;
    const inUse = defs.filter((def) => !def.removed);
    expect(inUse.map((def) => def.name)).toEqual(['Breakfast', 'Late', 'Four', 'Five']);
    // "Late" was removed before: it gets sh_late back.
    expect(inUse[1].id).toBe('sh_late');
    expect(defs.filter((def) => def.removed).map((def) => def.id).sort()).toEqual(['sh_brunch', 'sh_close', 'sh_prep']);
  });

  it('blocks blank and duplicate names', async () => {
    await renderWizard(SET_UP, '/setup?step=shifts');
    await heading('Name your shifts');

    // A just-added row isn't an error until Continue is pressed.
    click('+ Add a shift');
    expect(screen.queryByText('Give every shift a name.')).not.toBeInTheDocument();
    click('Continue');
    expect(screen.getByText('Give every shift a name.')).toBeInTheDocument();
    expect(screen.getByLabelText('Name of shift 3')).toHaveFocus();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Name your shifts');

    fireEvent.change(screen.getByLabelText('Name of shift 3'), { target: { value: 'dinner' } });
    expect(screen.getByText("Two shifts can't have the same name.")).toBeInTheDocument();
    click('Continue');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Name your shifts');

    fireEvent.change(screen.getByLabelText('Name of shift 3'), { target: { value: 'Late' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await toTeam();
  });

  it('adds and removes people needed on the shift\'s main role, showing the breakdown', async () => {
    await renderWizard(FRESH);
    await startWith();
    await toShifts();

    // Opening: Server 1 · Cook 1 → one more goes to Server (first on a tie).
    expect(screen.getAllByText('People needed: Server 1 · Cook 1')).toHaveLength(2);
    click('One more person for Opening');
    expect(screen.getByText('People needed: Server 2 · Cook 1')).toBeInTheDocument();
    // Fewer comes off the last role in the template's order first.
    click('One fewer person for Opening');
    expect(screen.getByText('People needed: Server 2')).toBeInTheDocument();
    expect(screen.getByText('35 shifts a week.')).toBeInTheDocument();
    click('One fewer person for Opening');
    expect(screen.getAllByText('People needed: Server 1')).toHaveLength(2); // Opening and Midday
    expect(screen.getByText('28 shifts a week.')).toBeInTheDocument();
  });

  it('changes the estimate with the usual shifts per person', async () => {
    await renderWizard(FRESH);
    await startWith();
    await toShifts();

    const estimate = () => screen.getByText(/you'll need about/).textContent;
    expect(estimate()).toMatch(/about 7 people/);

    const usual = screen.getByRole('group', { name: 'Usual shifts per person per week' });
    fireEvent.click(within(usual).getByRole('button', { name: 'Fewer usual shifts per person' }));
    expect(estimate()).toMatch(/about 9 people/); // 35 / 4

    fireEvent.click(within(usual).getByRole('button', { name: 'More usual shifts per person' }));
    fireEvent.click(within(usual).getByRole('button', { name: 'More usual shifts per person' }));
    expect(estimate()).toMatch(/about 6 people/); // 35 / 6

    await toTeam();
    expect(latest.settings.usualShiftsPerWeek).toBe(6);
  });

  it('asks before removing a shift that saved schedules use', async () => {
    const weekStart = getCurrentWeekStartDate('Monday');
    await renderWizard({
      ...SET_UP,
      schedules: [{ startDate: weekStart, role: 'Server', status: 'draft', assignments: { e1: { Monday: ['sh_close'] } } }],
    }, '/setup?step=shifts');
    await heading('Name your shifts');

    click('Remove Dinner');
    const sheet = await screen.findByRole('dialog', { name: 'Remove Dinner?' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Keep it' }));
    expect(screen.getByLabelText('Name of shift 2')).toHaveValue('Dinner');

    click('Remove Dinner');
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByLabelText('Name of shift 2')).not.toBeInTheDocument());
  });
});

describe('SetupWizard: Team step', () => {
  it('starts each person at the usual number, lets their own number override it, and adds up what they can cover', async () => {
    await renderWizard({ ...FRESH, settings: { ...FRESH.settings, usualShiftsPerWeek: 5 } });
    await startWith();
    await toShifts();
    await toTeam();

    // Continue is never blocked, even with nobody added.
    expect(screen.getByRole('button', { name: 'Draft my first week' })).toBeEnabled();
    expect(screen.getByText('Each person sets which days they can work when they sign in.')).toBeInTheDocument();

    addPerson('Maria', { limit: 4 });
    addPerson('Sam', { limit: 0 });
    addPerson('Ana');

    expect(screen.getByText('Server · 4 shifts a week')).toBeInTheDocument();
    expect(screen.getByText('Server · not scheduled yet')).toBeInTheDocument();
    expect(screen.getByText('Server · 5 shifts a week')).toBeInTheDocument();
    expect(screen.getByText('3 people added. Together they can cover about 9 of your 35 shifts.')).toBeInTheDocument();

    const saved = Object.fromEntries(latest.employees.map((employee) => [employee.name, employee.shiftsPerWeek]));
    expect(saved).toEqual({ Maria: 4, Sam: 0, Ana: 5 });
  });

  it('keeps an optional email, and adds the person without one if it looks wrong', async () => {
    await renderWizard(SET_UP, '/setup?step=team');
    await heading("Who's on your team?");

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Jo' } });
    fireEvent.change(screen.getByLabelText('Email (optional)'), { target: { value: 'jo@example.com' } });
    click('Add Jo');
    expect(latest.employees.find((employee) => employee.name === 'Jo').email).toBe('jo@example.com');

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Pat' } });
    fireEvent.change(screen.getByLabelText('Email (optional)'), { target: { value: 'not an email' } });
    expect(screen.getByText("That email doesn't look right.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Pat' })).toBeDisabled();
  });

  it('asks before replacing a week that already has a schedule', async () => {
    const weekStart = getCurrentWeekStartDate('Monday');
    await renderWizard({
      ...SET_UP,
      schedules: [{ startDate: weekStart, role: 'Server', status: 'published', assignments: { e1: { Tuesday: ['sh_open'] } } }],
    }, '/setup?step=team');
    await heading("Who's on your team?");

    click('Draft my first week');
    const sheet = await screen.findByRole('dialog', { name: 'This week already has a schedule' });
    expect(within(sheet).getByText(/Your team stops seeing this week until you publish it again/)).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Leave it as it is' }));

    await heading('Your first draft is ready');
    expect(latest.schedule.assignments.Server.e1.Tuesday).toEqual(['sh_open']);
    expect(latest.schedule.status).toBe('published');
  });
});

describe('SetupWizard: the three fixed bugs', () => {
  it('resumes at Hours after leaving there, instead of skipping the review', async () => {
    await renderWizard();
    await startWith();

    click('Save and exit');
    await heading('Home page');

    fireEvent.click(screen.getByRole('link', { name: 'Continue setup' }));
    await heading('When are you open?');
  });

  it('keeps a typed name when leaving the Team step without pressing Add', async () => {
    await renderWizard(SET_UP, '/setup?step=team');
    await heading("Who's on your team?");

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Typed Only' } });
    click('Save and exit');
    await heading('Home page');
    expect(latest.employees.map((employee) => employee.name)).toContain('Typed Only');

    fireEvent.click(screen.getByRole('link', { name: 'Continue setup' }));
    await heading("Who's on your team?");
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Also Typed' } });
    click('Draft my first week');
    await heading('Your first draft is ready');
    expect(latest.employees.map((employee) => employee.name)).toContain('Also Typed');
  });

  it('keeps edited hours after going back to Business and pressing Continue', async () => {
    await renderWizard();
    await startWith();

    click('Edit Monday to Friday');
    const sheet = await screen.findByRole('dialog', { name: 'Monday to Friday' });
    fireEvent.change(within(sheet).getByLabelText('Closes'), { target: { value: '20:00' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save' }));
    expect(screen.getByText('11:00 AM – 8:00 PM')).toBeInTheDocument();
    await toShifts();

    click('Back');
    await heading('When are you open?');
    click('Back');
    await heading("Let's set up your week");
    click('Continue');

    await heading('When are you open?');
    expect(screen.getByText('11:00 AM – 8:00 PM')).toBeInTheDocument();
    expect(latest.settings.operatingHours.Monday.closeTime).toBe('20:00');
  });
});

describe('SetupWizard: running it again', () => {
  it('starts at Business with the current setup kept, asks before a different type replaces it, and exits to More', async () => {
    await renderWizard(SET_UP, '/more');
    fireEvent.click(screen.getByRole('link', { name: 'Guided setup' }));
    await heading("Let's set up your week");

    expect(screen.getByRole('radio', { name: /Keep my current setup/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('Business name')).toHaveValue('Test Diner');

    fireEvent.click(screen.getByRole('radio', { name: /Cafe or coffee shop/ }));
    click('Continue');
    const sheet = await screen.findByRole('dialog', { name: 'Use the Cafe or coffee shop setup?' });
    expect(within(sheet).getByText('Breakfast, Dinner')).toBeInTheDocument();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Keep my setup' }));

    expect(latest.settings.shiftDefs.map((def) => def.name)).toEqual(['Breakfast', 'Dinner']);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent("Let's set up your week");

    // Keeping the current setup goes on without changing anything.
    fireEvent.click(screen.getByRole('radio', { name: /Keep my current setup/ }));
    click('Continue');
    await heading('When are you open?');
    expect(latest.settings.shiftDefs.map((def) => def.name)).toEqual(['Breakfast', 'Dinner']);

    click('Save and exit');
    await heading('More page');
  });

  it('replaces the setup only after the owner agrees, and never removes people', async () => {
    await renderWizard(SET_UP, '/setup?from=more');

    fireEvent.click(screen.getByRole('radio', { name: /Cafe or coffee shop/ }));
    click('Continue');
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Replace it' }));

    await heading('When are you open?');
    expect(latest.settings.shiftDefs.filter((def) => !def.removed).map((def) => def.name)).toEqual(['Opening', 'Midday', 'Closing']);
    // The shifts it replaced are kept, marked removed, so past weeks keep their names.
    expect(latest.settings.shiftDefs.filter((def) => def.removed).map((def) => def.name)).toEqual(['Breakfast', 'Dinner']);
    expect(latest.employees.map((employee) => employee.name)).toEqual(['Maria Lopez']);
  });
});

describe('SetupWizard: describing the business', () => {
  it('drafts a setup from a description using the organisation\'s shift ids', async () => {
    mockRequestAiSetup.mockResolvedValue({
      ok: true,
      payload: {
        shiftDefs: [{ id: 'sh_open', name: 'Morning', start: '06:00', end: '' }],
        teamRoles: ['Baker'],
        operatingHours: openHours('06:00', '15:00', ['Monday']),
        roleCoverage: { Baker: { Tuesday: { sh_open: 2 } } },
        weekStartsOn: 'Tuesday',
      },
    });
    await renderWizard();

    fireEvent.change(screen.getByLabelText('Business name'), { target: { value: 'Crumb' } });
    fireEvent.click(screen.getByRole('radio', { name: /Something else/ }));
    fireEvent.change(screen.getByLabelText('Tell us about your business'), {
      target: { value: 'A neighbourhood bakery, open early Tuesday to Sunday.' },
    });
    click('Continue');

    await heading('When are you open?');
    expect(mockRequestAiSetup).toHaveBeenCalledOnce();
    const [, text, , options] = mockRequestAiSetup.mock.calls[0];
    expect(text).toMatch(/bakery/);
    expect(options.orgShiftDefs.map((def) => def.id)).toContain('sh_open');
    expect(latest.settings.shiftDefs.map((def) => def.name)).toEqual(['Morning']);
    expect(screen.getByText('Tuesday to Sunday')).toBeInTheDocument();
    expect(screen.getByText('Closed')).toBeInTheDocument();
  });

  it('hides "Something else" when describing isn\'t available', async () => {
    mockRequestAiSetup.mockResolvedValue({ error: 'ai-unavailable' });
    await renderWizard();

    fireEvent.change(screen.getByLabelText('Business name'), { target: { value: 'Crumb' } });
    fireEvent.click(screen.getByRole('radio', { name: /Something else/ }));
    fireEvent.change(screen.getByLabelText('Tell us about your business'), { target: { value: 'A small taco shop.' } });
    click('Continue');

    await waitFor(() => expect(screen.queryByRole('radio', { name: /Something else/ })).not.toBeInTheDocument());
    expect(screen.getByText(/Describing your business isn't available right now/)).toBeInTheDocument();
  });
});
