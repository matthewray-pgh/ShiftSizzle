import { describe, expect, it, vi } from 'vitest';

import { DAYS, getActiveShiftDefs } from './AppState';
import { AI_UNAVAILABLE, aiSetupToSettingsPayload, mapWithConcurrency, requestAiSchedule, requestAiSetup, requestTunedCoverage } from './aiAssist';

const SAMPLE_SETUP = {
  week_starts_on: 'Monday',
  shift_types: [
    { label: 'Open', start_time: '07:00', end_time: '12:00' },
    { label: 'Close', start_time: '12:00', end_time: '18:00' },
    { label: 'Bad', start_time: 'nope', end_time: null },
  ],
  team_roles: ['Barista', 'Shift Lead', 'Barista'],
  operating_hours: [
    { day: 'Monday', is_open: true, open_time: '07:00', close_time: '18:00' },
    { day: 'Tuesday', is_open: true, open_time: '07:00', close_time: '18:00' },
    { day: 'Sunday', is_open: false, open_time: null, close_time: null },
  ],
  coverage: [
    { role: 'Barista', shift_label: 'Open', count: 2 },
    { role: 'Barista', shift_label: 'Close', count: 1 },
    { role: 'Shift Lead', shift_label: 'Open', count: 1 },
    { role: 'Ghost', shift_label: 'Open', count: 5 },
  ],
  summary: 'Cafe open Mon–Sat.',
};

describe('aiSetupToSettingsPayload', () => {
  it('maps the assistant JSON into a settings payload', () => {
    const payload = aiSetupToSettingsPayload(SAMPLE_SETUP);
    const [open, , bad] = payload.shiftDefs;

    expect(getActiveShiftDefs(payload.shiftDefs).map((def) => def.name)).toEqual(['Open', 'Close', 'Bad']);
    // The starting Mid it replaced is kept, marked removed.
    expect(payload.shiftDefs.filter((def) => def.removed).map((def) => def.name)).toEqual(['Mid']);
    expect(open).toEqual({ id: open.id, name: 'Open', start: '07:00', end: '12:00' });
    expect(bad).toEqual({ id: bad.id, name: 'Bad', start: '', end: '' });
    expect(payload.teamRoles).toEqual(['Barista', 'Shift Lead']);
    expect(payload.weekStartsOn).toBe('Monday');
  });

  it('keys coverage by shift id and reuses ids from the organisation\'s other locations', () => {
    // This location has its own "Open" and "Close" (the defaults); "Bad"
    // only exists at another location.
    const payload = aiSetupToSettingsPayload(SAMPLE_SETUP, {}, { orgShiftDefs: [{ id: 'sh_elsewhere', name: 'Bad' }] });
    const [open, close, bad] = payload.shiftDefs;

    expect([open.id, close.id, bad.id]).toEqual(['sh_open', 'sh_close', 'sh_elsewhere']);
    expect(payload.roleCoverage.Barista.Monday).toEqual({ [open.id]: 2, [close.id]: 1 });
  });

  it('keeps at most 5 distinct shifts', () => {
    const labels = ['A', 'B', 'A', 'C', 'D', 'E', 'F'];
    const payload = aiSetupToSettingsPayload({ ...SAMPLE_SETUP, shift_types: labels.map((label) => ({ label })) });

    expect(payload.shiftDefs.map((def) => def.name)).toEqual(['A', 'B', 'C', 'D', 'E']);
  });

  it('fills all 7 days and closes days the model marked closed', () => {
    const payload = aiSetupToSettingsPayload(SAMPLE_SETUP);

    expect(Object.keys(payload.operatingHours)).toEqual(DAYS);
    expect(payload.operatingHours.Monday).toEqual({ isOpen: true, openTime: '07:00', closeTime: '18:00' });
    expect(payload.operatingHours.Sunday).toEqual({ isOpen: false, openTime: '', closeTime: '' });
    // Days the model didn't mention default to closed rather than guessed-open.
    expect(payload.operatingHours.Friday.isOpen).toBe(false);
  });

  it('keeps coverage only for known roles and shifts, expanded to open days, keyed by shift id', () => {
    const payload = aiSetupToSettingsPayload(SAMPLE_SETUP);
    const [open, close] = payload.shiftDefs.map((def) => def.id);

    // Only shifts the model gave a count for appear here; AppState's
    // normalizeRoleCoverage backfills the rest to 0 when the payload lands.
    expect(payload.roleCoverage.Barista.Monday).toEqual({ [open]: 2, [close]: 1 });
    expect(payload.roleCoverage.Barista.Sunday).toEqual({ [open]: 0, [close]: 0 });
    expect(payload.roleCoverage.Ghost).toBeUndefined();
  });

  it('keeps the id of a shift the business already has under the same name', () => {
    const payload = aiSetupToSettingsPayload(SAMPLE_SETUP, {
      shiftDefs: [{ id: 'sh_existing', name: 'Close', start: '', end: '' }],
    });

    expect(payload.shiftDefs.find((def) => def.name === 'Close').id).toBe('sh_existing');
    expect(payload.roleCoverage.Barista.Monday.sh_existing).toBe(1);
  });

  it('returns null when essentials are missing', () => {
    expect(aiSetupToSettingsPayload(null)).toBeNull();
    expect(aiSetupToSettingsPayload({ shift_types: [], team_roles: ['x'] })).toBeNull();
    expect(aiSetupToSettingsPayload({ shift_types: [{ label: 'Open', start_time: null, end_time: null }], team_roles: [] })).toBeNull();
  });
});

const fakeSupabase = (invokeImpl) => ({ functions: { invoke: vi.fn(invokeImpl) } });

// What supabase-js returns for a non-2xx answer: no data, and the Response
// on `error.context`.
const httpError = (status, body) => ({
  data: null,
  error: {
    name: 'FunctionsHttpError',
    message: 'Edge Function returned a non-2xx status code',
    context: new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
  },
});
const notDeployed = () => httpError(404, { code: 'NOT_FOUND', message: 'Requested function was not found' });

describe('requestAiSetup', () => {
  it('returns a dispatch-ready payload on success', async () => {
    const supabase = fakeSupabase(async () => ({ data: { ok: true, setup: SAMPLE_SETUP }, error: null }));

    const result = await requestAiSetup(supabase, 'A cafe open weekdays');

    expect(result.ok).toBe(true);
    expect(result.payload.teamRoles).toEqual(['Barista', 'Shift Lead']);
    expect(result.summary).toBe('Cafe open Mon–Sat.');
  });

  it('signals AI_UNAVAILABLE only when the function is not deployed', async () => {
    expect(await requestAiSetup(fakeSupabase(async () => notDeployed()), 'A cafe')).toEqual({ error: AI_UNAVAILABLE });
  });

  it('reports a network failure as its own message, not AI_UNAVAILABLE', async () => {
    const supabase = fakeSupabase(async () => ({
      data: null,
      error: { name: 'FunctionsFetchError', message: 'Failed to send a request to the Edge Function' },
    }));

    const result = await requestAiSetup(supabase, 'A cafe');

    expect(result.error).not.toBe(AI_UNAVAILABLE);
    expect(result.error).toMatch(/couldn't reach the ai service/i);
  });

  it('shows the function\'s own message for a non-2xx answer', async () => {
    const supabase = fakeSupabase(async () => httpError(504, { error: 'The AI service took too long to respond. Try again.', code: 'ai_timeout' }));

    expect(await requestAiSetup(supabase, 'A cafe')).toEqual({ error: 'The AI service took too long to respond. Try again.' });
  });

  it('falls back to a generic message when the error body is unreadable', async () => {
    const supabase = fakeSupabase(async () => httpError(500, 'Internal Server Error'));

    expect(await requestAiSetup(supabase, 'A cafe')).toEqual({ error: 'Setup generation failed. Try again.' });
  });

  it('passes a real server error through', async () => {
    const supabase = fakeSupabase(async () => ({ data: { error: 'Not authorized to configure this workspace' }, error: null }));

    expect(await requestAiSetup(supabase, 'A cafe')).toEqual({ error: 'Not authorized to configure this workspace' });
  });

  it('rejects an incomplete generated setup', async () => {
    const supabase = fakeSupabase(async () => ({ data: { ok: true, setup: { shift_types: [], team_roles: [] } }, error: null }));

    const result = await requestAiSetup(supabase, 'A cafe');
    expect(result.error).toMatch(/incomplete/i);
  });
});

describe('requestTunedCoverage', () => {
  const args = {
    templateLabel: 'Full-service restaurant',
    roles: ['Server', 'Cook'],
    shiftDefs: [{ id: 'sh_open', name: 'Open' }, { id: 'sh_close', name: 'Close' }],
    note: 'we seat 60',
  };

  it('keeps only the headcounts for the template\'s own roles and shifts', async () => {
    const supabase = fakeSupabase(async () => ({
      data: {
        ok: true,
        setup: {
          ...SAMPLE_SETUP,
          shift_types: [{ label: 'Open', start_time: null, end_time: null }, { label: 'Close', start_time: null, end_time: null }],
          team_roles: ['Server', 'Cook'],
          coverage: [
            { role: 'Server', shift_label: 'Open', count: 3 },
            { role: 'Server', shift_label: 'Close', count: 4 },
            { role: 'Cook', shift_label: 'Open', count: 2 },
            { role: 'Host', shift_label: 'Open', count: 9 },
          ],
          summary: 'Bumped dinner staffing.',
        },
      },
      error: null,
    }));

    const result = await requestTunedCoverage(supabase, args);

    expect(result.ok).toBe(true);
    expect(result.coverageByRole).toEqual({ Server: { sh_open: 3, sh_close: 4 }, Cook: { sh_open: 2 } });
    expect(supabase.functions.invoke.mock.calls[0][1].body.description).toContain('Keep exactly these shift labels: Open, Close.');
    expect(result.summary).toBe('Bumped dinner staffing.');
  });

  it('passes AI_UNAVAILABLE through', async () => {
    expect(await requestTunedCoverage(fakeSupabase(async () => notDeployed()), args)).toEqual({ error: AI_UNAVAILABLE });
  });

  it('errors when nothing usable came back', async () => {
    const supabase = fakeSupabase(async () => ({
      data: { ok: true, setup: { ...SAMPLE_SETUP, shift_types: [{ label: 'Open', start_time: null, end_time: null }], team_roles: ['Server'], coverage: [{ role: 'Ghost', shift_label: 'Nope', count: 5 }] } },
      error: null,
    }));

    const result = await requestTunedCoverage(supabase, args);
    expect(result.error).toMatch(/empty/i);
  });
});

describe('requestAiSchedule', () => {
  it('normalizes the draft assignments, turning shift names back into ids', async () => {
    const supabase = fakeSupabase(async () => ({
      data: {
        ok: true,
        draft: {
          assignments: [
            { employee_id: 'e1', day: 'Monday', shift: 'Open' },
            { employee_id: 'e2', day: 'Monday', shift: 'Brunch' },
            { employee_id: '', day: 'Monday', shift: 'Open' },
            { day: 'Tuesday', shift: 'Close' },
          ],
          notes: 'Tuesday close is short one.',
        },
      },
      error: null,
    }));

    const result = await requestAiSchedule(supabase, { role: 'Barista' }, { shiftDefs: [{ id: 'sh_open', name: 'Open' }] });

    expect(result.ok).toBe(true);
    expect(result.assignments).toEqual([{ employeeId: 'e1', day: 'Monday', shift: 'sh_open' }]);
    expect(result.notes).toBe('Tuesday close is short one.');
  });

  it('signals AI_UNAVAILABLE on a 404', async () => {
    expect(await requestAiSchedule(fakeSupabase(async () => notDeployed()), { role: 'Barista' })).toEqual({ error: AI_UNAVAILABLE });
  });

  it('surfaces a usage-limit error instead of falling back', async () => {
    const message = 'Your workspace has used all of its AI schedule drafts for today. Try again later, or use Auto-fill.';
    const supabase = fakeSupabase(async () => httpError(429, { error: message, code: 'ai_quota_exceeded' }));

    expect(await requestAiSchedule(supabase, { role: 'Barista' })).toEqual({ error: message });
  });

  it('surfaces a server error instead of falling back', async () => {
    const supabase = fakeSupabase(async () => httpError(502, { error: 'The AI service returned a malformed response.', code: 'ai_malformed_output' }));

    expect(await requestAiSchedule(supabase, { role: 'Barista' })).toEqual({ error: 'The AI service returned a malformed response.' });
  });
});

describe('mapWithConcurrency', () => {
  it('keeps input order and never exceeds the limit', async () => {
    let inFlight = 0;
    let peak = 0;

    const results = await mapWithConcurrency([30, 5, 20, 1, 10], 2, async (delay, index) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => { setTimeout(resolve, delay); });
      inFlight -= 1;

      return index;
    });

    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it('handles an empty list', async () => {
    expect(await mapWithConcurrency([], 3, async () => 1)).toEqual([]);
  });
});
