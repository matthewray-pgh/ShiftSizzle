import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderView } from '../../test/renderView';
import { Settings } from './Settings';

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

beforeEach(() => {
  resetFakeSupabase();
});

describe('Settings view', () => {
  it('renders the settings page', async () => {
    await renderView(Settings);

    expect(screen.getByText('Defaults for staffing, roles, and hours.')).toBeInTheDocument();
    expect(screen.getByText('Workspace Details')).toBeInTheDocument();
    expect(screen.getByText('Shift Types')).toBeInTheDocument();
    expect(screen.getByText('Team Roles')).toBeInTheDocument();
    expect(screen.getByText('Scheduling Week')).toBeInTheDocument();
    expect(screen.getByText('Business Hours')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Sunday' })).toBeInTheDocument();
    expect(screen.getAllByLabelText('Open').length).toBeGreaterThan(0);
    expect(screen.getByText('No changes to save')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled();
  });

  it('sets a per-day override for a shift type and keeps it through a save', async () => {
    await renderView(Settings);

    fireEvent.click(screen.getAllByText('Vary by day')[0]);

    const fridayStart = screen.getByLabelText('Open Friday start time');
    fireEvent.change(fridayStart, { target: { value: '08:00' } });

    expect(fridayStart).toHaveValue('08:00');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.getByText('All changes saved')).toBeInTheDocument();
    expect(screen.getByLabelText('Open Friday start time')).toHaveValue('08:00');
    expect(screen.getByLabelText('Open Monday start time')).toHaveValue('');
  });

  it('renames a shift in place, keeping its id', async () => {
    await renderView(Settings);

    const [firstName] = screen.getAllByLabelText('Shift name');
    fireEvent.change(firstName, { target: { value: 'Breakfast' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.getByText('All changes saved')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Shift name')[0]).toHaveValue('Breakfast');

    await vi.waitFor(() =>
      expect(supabase.__tables.locations[0].shift_defs[0]).toMatchObject({ id: 'Open', name: 'Breakfast' }));
  });

  it('will not save a shift with no name or a name another shift has', async () => {
    await renderView(Settings);

    const [openName, midName] = screen.getAllByLabelText('Shift name');

    fireEvent.change(openName, { target: { value: '   ' } });
    expect(screen.getByText('Give this shift a name.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    fireEvent.change(openName, { target: { value: 'Mid' } });
    expect(screen.getAllByText('Another shift already has this name.').length).toBe(2);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();

    fireEvent.change(midName, { target: { value: 'Swing' } });
    expect(screen.queryByText('Another shift already has this name.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('lets a shift have a start time and no end time', async () => {
    await renderView(Settings);

    expect(screen.getAllByLabelText('End (optional)')[0]).toHaveValue('');
    fireEvent.change(screen.getAllByLabelText('Start')[0], { target: { value: '07:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.getByText('All changes saved')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Start')[0]).toHaveValue('07:00');
    expect(screen.getAllByLabelText('End (optional)')[0]).toHaveValue('');
  });

  it('saves every dirty section in one action and shows a single confirmation', async () => {
    await renderView(Settings);

    fireEvent.change(screen.getByLabelText('Location Name'), { target: { value: 'Uptown Diner' } });
    fireEvent.change(screen.getByLabelText('Week Starts On'), { target: { value: 'Monday' } });

    expect(screen.getAllByText('Unsaved changes').length).toBe(3);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    expect(screen.getByText('All changes saved')).toBeInTheDocument();
    expect(screen.getByLabelText('Location Name')).toHaveValue('Uptown Diner');
    expect(screen.getByLabelText('Week Starts On')).toHaveValue('Monday');
  });

  it('renders each section as a collapsible header, all expanded by default', async () => {
    await renderView(Settings);

    const workspace = screen.getByRole('button', { name: 'Workspace Details' });
    const businessHours = screen.getByRole('button', { name: 'Business Hours' });

    expect(workspace).toHaveAttribute('aria-expanded', 'true');
    expect(businessHours).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(businessHours);
    expect(businessHours).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(businessHours);
    expect(businessHours).toHaveAttribute('aria-expanded', 'true');
  });

  it('fills business hours from the "Weekdays 9–5" preset', async () => {
    await renderView(Settings, { settings: { weekStartsOn: 'Monday' } });

    fireEvent.click(screen.getByRole('button', { name: 'Weekdays 9–5' }));

    const openInputs = screen.getAllByLabelText('Open').filter((input) => input.type === 'time');
    // In week order from the Monday start: Mon, Tue, Wed, Thu, Fri, Sat, Sun
    expect(openInputs.map((input) => input.value)).toEqual([
      '09:00', '09:00', '09:00', '09:00', '09:00', '', '',
    ]);
    expect(openInputs[0]).toBeEnabled();
    expect(openInputs[6]).toBeDisabled();
  });

  it('discards unsaved edits across all sections', async () => {
    await renderView(Settings);

    fireEvent.change(screen.getByLabelText('Location Name'), { target: { value: 'Uptown Diner' } });
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    expect(screen.getByLabelText('Location Name')).not.toHaveValue('Uptown Diner');
    expect(screen.getByText('No changes to save')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('requires a name before adding a location, and clears the error once fixed', async () => {
    await renderView(Settings);

    fireEvent.click(screen.getByRole('button', { name: 'Add Location' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a location name.');

    fireEvent.change(screen.getByLabelText('Add Location'), { target: { value: 'Downtown' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Add Location' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Downtown')).toBeInTheDocument();
  });
});
