// A shift taken out in Settings is hidden there and from new weeks, kept
// (marked removed) in the saved shift list, shown by its saved name in a
// past week, and gets its id back when added again by name.
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderView } from '../test/renderView';
import { History } from './History/History';
import { Settings } from './Settings/Settings';

vi.mock('../lib/supabaseClient', async () => {
  const { createFakeSupabaseClient } = await import('../test/fakeSupabaseClient');
  return { supabase: createFakeSupabaseClient() };
});

const { supabase } = await import('../lib/supabaseClient');

beforeEach(() => {
  Object.values(supabase.__tables).forEach((rows) => { rows.length = 0; });
  supabase.__setSession(null);
});

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const openEveryDay = Object.fromEntries(DAYS.map((day) => [day, { isOpen: true, openTime: '09:00', closeTime: '22:00' }]));
const savedShiftDefs = () => supabase.__tables.locations[0].shift_defs;
const shiftNames = () => screen.getAllByLabelText('Shift name').map((input) => input.value);

describe('removing a shift in Settings', () => {
  it('hides it, keeps it marked removed, and gives its id back when added again', async () => {
    await renderView(Settings, {
      settings: { shiftDefs: [
        { id: 'sh_open', name: 'Open', start: '07:00', end: '' },
        { id: 'sh_mid', name: 'Mid', start: '11:00', end: '' },
        { id: 'sh_close', name: 'Close', start: '16:00', end: '' },
      ] },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Remove Mid shift type' }));
    expect(shiftNames()).toEqual(['Open', 'Close']);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('All changes saved')).toBeInTheDocument();
    expect(shiftNames()).toEqual(['Open', 'Close']);
    await waitFor(() => expect(savedShiftDefs()).toContainEqual({ id: 'sh_mid', name: 'Mid', start: '11:00', end: '', removed: true }));

    // Adding "Mid" back reuses sh_mid and clears the flag.
    fireEvent.change(screen.getByLabelText('Add Shift Type'), { target: { value: 'Mid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Shift' }));
    expect(shiftNames()).toEqual(['Open', 'Close', 'Mid']);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(savedShiftDefs().map((def) => [def.id, def.name, Boolean(def.removed)])).toEqual([
      ['sh_open', 'Open', false], ['sh_close', 'Close', false], ['sh_mid', 'Mid', false],
    ]));
    expect(savedShiftDefs()[2].start).toBe('11:00');
  });

  it('lets a new name match a removed shift only by adding it back', async () => {
    await renderView(Settings, {
      settings: { shiftDefs: [
        { id: 'sh_open', name: 'Open', start: '', end: '' },
        { id: 'sh_mid', name: 'Mid', start: '', end: '', removed: true },
      ] },
    });

    // The removed shift isn't listed, and doesn't block its name.
    expect(shiftNames()).toEqual(['Open']);
    fireEvent.change(screen.getByLabelText('Shift name'), { target: { value: 'Mid' } });
    expect(screen.queryByText('Another shift already has this name.')).not.toBeInTheDocument();
  });
});

describe('a past week with a removed shift', () => {
  it('still shows the saved name and counts it in History', async () => {
    await renderView(History, {
      settings: {
        weekStartsOn: 'Monday',
        operatingHours: openEveryDay,
        teamRoles: ['Server'],
        shiftDefs: [
          { id: 'sh_open', name: 'Open', start: '', end: '' },
          { id: 'sh_mid', name: 'Mid', start: '', end: '', removed: true },
        ],
      },
      employees: [{ id: '1', name: 'Ana Diaz', roles: ['Server'], shiftsPerWeek: 5 }],
      schedules: [{
        weekLabel: 'Jun 1 - Jun 7, 2026', startDate: '2026-06-01', endDate: '2026-06-07', role: 'Server', status: 'published',
        requirements: { Monday: { sh_open: 1, sh_mid: 1 } },
        assignments: { 1: { Monday: ['sh_mid'] } },
      }],
    });

    expect(await screen.findByText(/1 of 2 shifts filled/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Jun 1 - Jun 7, 2026').closest('button'));
    expect(await screen.findByText('Mid', { selector: '.history__assignment-chip' })).toBeInTheDocument();
    expect(screen.queryByText('Removed shift')).not.toBeInTheDocument();
  });
});
