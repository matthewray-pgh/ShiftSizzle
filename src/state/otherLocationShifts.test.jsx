// Weekly limits count shifts at the business's other locations. The app
// asks the server only for the counts (other_location_shift_counts,
// migration 0014), because a manager may not be able to read the other
// location's schedule.
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AppStateProvider, getCurrentWeekStartDate, getOtherLocationShiftCount, useAppState } from './AppState';
import { AuthProvider } from './AuthState';
import { seedFakeSupabase } from '../test/fakeSupabaseClient';

vi.mock('../lib/supabaseClient', async () => {
  const { createFakeSupabaseClient } = await import('../test/fakeSupabaseClient');
  return { supabase: createFakeSupabaseClient() };
});

const { supabase } = await import('../lib/supabaseClient');

let latest = null;
const Probe = () => {
  const { state } = useAppState();
  latest = state;
  return <span>{state.isHydrated ? `Ana elsewhere: ${getOtherLocationShiftCount(state, 'ana')}` : 'loading'}</span>;
};

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

beforeEach(() => {
  Object.values(supabase.__tables).forEach((rows) => { rows.length = 0; });
  supabase.__setSession(null);
  latest = null;
});

const setUp = (accountRole) => {
  seedFakeSupabase(supabase, {
    accountRole,
    settings: { weekStartsOn: 'Monday', operatingHours: Object.fromEntries(DAYS.map((day) => [day, { isOpen: true, openTime: '09:00', closeTime: '17:00' }])) },
    employees: [{ id: 'ana', name: 'Ana Diaz', roles: ['Server'], shiftsPerWeek: 5 }],
  });
  const weekStart = getCurrentWeekStartDate('Monday');
  supabase.__tables.locations.push({ id: 'uptown', org_id: 'test-org', name: 'Uptown', address: '', shift_defs: [], team_roles: ['Server'], week_starts_on: 'Monday', operating_hours: {}, role_coverage: {}, usual_shifts_per_week: 5, is_archived: false });
  supabase.__tables.schedule_records.push({
    id: 'uptown-week', org_id: 'test-org', location_id: 'uptown', week_label: '', start_date: weekStart, end_date: weekStart,
    role: 'Server', status: 'draft', requirements: {}, assignments: { ana: { Monday: ['Open'], Wednesday: ['Close'] } },
    notes: '', saved_at: null, published_at: null, version: 1,
  });

  render(<AuthProvider><AppStateProvider><Probe /></AppStateProvider></AuthProvider>);
};

describe('shifts at other locations', () => {
  it('loads the counts for the week on screen', async () => {
    setUp('owner');

    expect(await screen.findByText('Ana elsewhere: 2')).toBeInTheDocument();
    expect(latest.otherLocationShifts).toMatchObject({ locationId: latest.currentLocationId, startDate: latest.schedule.startDate });
  });

  it('does not ask for them for staff', async () => {
    setUp('staff');

    await screen.findByText(/Ana elsewhere/);
    await waitFor(() => expect(latest.isHydrated).toBe(true));
    expect(latest.otherLocationShifts).toBeNull();
  });
});
