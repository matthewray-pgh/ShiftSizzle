// The same week must show the same three numbers (shifts needed, filled,
// spots left) on Home, in the builder and in History. They used to be
// counted four different ways; this is the check that they agree.
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppStateProvider, getCurrentWeekStartDate } from '../state/AppState';
import { AuthProvider } from '../state/AuthState';
import { seedFakeSupabase } from '../test/fakeSupabaseClient';
import { HydrationGate, renderView } from '../test/renderView';
import { Dashboard } from './Dashboard/Dashboard';
import { History } from './History/History';
import { Scheduler } from './Scheduler/Scheduler';

vi.mock('../lib/supabaseClient', async () => {
  const { createFakeSupabaseClient } = await import('../test/fakeSupabaseClient');
  return { supabase: createFakeSupabaseClient() };
});

const { supabase } = await import('../lib/supabaseClient');

const reset = () => {
  Object.values(supabase.__tables).forEach((rows) => { rows.length = 0; });
  supabase.__setSession(null);
};

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const openMondayTuesday = Object.fromEntries(DAYS.map((day) => [day, ['Monday', 'Tuesday'].includes(day)
  ? { isOpen: true, openTime: '09:00', closeTime: '17:00' }
  : { isOpen: false, openTime: '', closeTime: '' }]));
const everyDay = Object.fromEntries(DAYS.map((day) => [day, ['Open']]));

// This week: Servers are saved (2 needed Monday, 1 Tuesday; three people on
// Monday, one more than needed). Cooks need 1 each day from Settings but
// haven't been saved yet. Needed 5, filled 2, spots 3.
//
// Before the fix: History counted only the saved Server row (2 of 3) and
// would also have mixed in another location's weeks; Home's "Shifts
// scheduled" counted the extra Monday server (3).
const seed = () => {
  const weekStart = getCurrentWeekStartDate('Monday');
  const end = new Date(`${weekStart}T12:00:00`);
  end.setDate(end.getDate() + 6);
  const weekEnd = `${end.getFullYear()}-${`${end.getMonth() + 1}`.padStart(2, '0')}-${`${end.getDate()}`.padStart(2, '0')}`;

  return {
    weekStart,
    data: {
      settings: {
        weekStartsOn: 'Monday',
        operatingHours: openMondayTuesday,
        teamRoles: ['Server', 'Cook'],
        roleCoverage: { Cook: { Monday: { Open: 1 }, Tuesday: { Open: 1 } } },
      },
      employees: [
        { id: '1', name: 'Ana Diaz', roles: ['Server'], shiftsPerWeek: 5, availability: everyDay },
        { id: '2', name: 'Ben Ito', roles: ['Server'], shiftsPerWeek: 5, availability: everyDay },
        { id: '3', name: 'Cy Moss', roles: ['Server'], shiftsPerWeek: 5, availability: everyDay },
        { id: '4', name: 'Dee Park', roles: ['Cook'], shiftsPerWeek: 5, availability: everyDay },
      ],
      employeeId: '1',
      schedules: [{
        weekLabel: 'This week', startDate: weekStart, endDate: weekEnd, role: 'Server', status: 'draft',
        requirements: { Monday: { Open: 2 }, Tuesday: { Open: 1 } },
        assignments: { 1: { Monday: ['Open'] }, 2: { Monday: ['Open'] }, 3: { Monday: ['Open'] } },
      }],
    },
  };
};

const metric = (label) => screen.getByText(label).closest('.dashboard__metric').querySelector('.dashboard__metric-value').textContent;

beforeEach(reset);
afterEach(() => vi.useRealTimers());

describe('one set of numbers', () => {
  it('shows the same needed, filled and spots on Home, in the builder and in History', async () => {
    const { data } = seed();

    // Each check waits for its value: a view can still be settling on this
    // week when it first appears.
    const home = await renderView(Dashboard, data);
    await waitFor(() => expect(metric('Spots to fill')).toBe('3'));
    expect(metric('Shifts filled')).toBe('2');
    expect(metric('Coverage')).toBe('40%'); // 2 of 5
    // The shift named "Open" keeps its name; only "N open" wording changed.
    expect(screen.getByText('Open', { selector: '.dashboard__schedule-chip' })).toBeInTheDocument();
    home.unmount();
    reset();

    const builder = await renderView(Scheduler, data);
    expect(await screen.findByText(/^2 of 5 shifts filled · 3 spots left/)).toBeInTheDocument();
    expect(screen.queryByText(/\d+ open\b/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/^Open\b/).length).toBeGreaterThan(0);
    builder.unmount();
    reset();

    await renderView(History, data);
    const row = (await screen.findByText('This week')).closest('.history__week');
    expect(await within(row).findByText('2 of 5 shifts filled · 3 spots left')).toBeInTheDocument();
  });

  it('leaves another location\'s weeks out of History', async () => {
    const { data } = seed();
    seedFakeSupabase(supabase, data);
    // A week saved at a different location of the same business, added
    // after the main location so the app still opens on the main one.
    supabase.__tables.locations.push({ id: 'other-loc', org_id: 'test-org', name: 'Uptown', address: '', shift_defs: [], team_roles: ['Server'], week_starts_on: 'Monday', operating_hours: {}, role_coverage: {}, usual_shifts_per_week: 5, is_archived: false });
    supabase.__tables.schedule_records.push({
      id: 'other-week', org_id: 'test-org', location_id: 'other-loc', week_label: 'Other location week',
      start_date: '2026-03-02', end_date: '2026-03-08', role: 'Server', status: 'published',
      requirements: { Monday: { Open: 40 } }, assignments: {}, notes: '', saved_at: null, published_at: null, version: 1,
    });

    render(
      <MemoryRouter>
        <AuthProvider>
          <AppStateProvider>
            <HydrationGate>
              <History />
            </HydrationGate>
          </AppStateProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('This week')).toBeInTheDocument();
    expect(screen.queryByText('Other location week')).not.toBeInTheDocument();
  });
});
