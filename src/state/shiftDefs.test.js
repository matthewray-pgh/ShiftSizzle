import { describe, expect, it } from 'vitest';

import {
  buildShiftDefs,
  createShiftId,
  DEFAULT_SHIFT_DEFS,
  formatShiftLabel,
  formatShiftTimeRange,
  getShiftName,
  getShiftTime,
  getShiftTypes,
  normalizeShiftDefs,
} from './AppState';

describe('shift definitions', () => {
  it('falls back to Open, Mid and Close when a location has none', () => {
    expect(normalizeShiftDefs([])).toEqual(DEFAULT_SHIFT_DEFS);
    expect(normalizeShiftDefs(undefined)).toEqual(DEFAULT_SHIFT_DEFS);
    expect(getShiftTypes({})).toEqual(['sh_open', 'sh_mid', 'sh_close']);
  });

  it('keeps the order, trims names, and leaves the end time optional', () => {
    expect(normalizeShiftDefs([
      { id: 'a', name: ' Brunch ', start: '09:00' },
      { id: 'b', name: 'Close', start: '16:00', end: '23:00' },
    ])).toEqual([
      { id: 'a', name: 'Brunch', start: '09:00', end: '' },
      { id: 'b', name: 'Close', start: '16:00', end: '23:00' },
    ]);
  });

  it('drops entries with no id or name, and repeats of an id or a name', () => {
    const result = normalizeShiftDefs([
      { id: 'a', name: 'Open' },
      { id: '', name: 'Nameless id' },
      { id: 'b', name: '  ' },
      { id: 'a', name: 'Same id' },
      { id: 'c', name: 'Open' },
      { id: 'd', name: 'Close' },
    ]);

    expect(result.map((def) => [def.id, def.name])).toEqual([['a', 'Open'], ['d', 'Close']]);
  });

  it('coerces non-string times to empty strings', () => {
    expect(normalizeShiftDefs([{ id: 'a', name: 'Open', start: 600, end: null }])[0])
      .toEqual({ id: 'a', name: 'Open', start: '', end: '' });
  });

  it('shows a shift by its name, and renaming it renames it everywhere', () => {
    const settings = { shiftDefs: [{ id: 'sh_1', name: 'Open', start: '06:00', end: '11:00' }] };

    expect(getShiftName(settings, 'sh_1')).toBe('Open');
    expect(formatShiftLabel(settings, 'sh_1')).toBe('Open · 6a–11a');

    const renamed = { shiftDefs: [{ ...settings.shiftDefs[0], name: 'Breakfast' }] };
    expect(formatShiftLabel(renamed, 'sh_1')).toBe('Breakfast · 6a–11a');
  });

  it('names a shift that no longer exists as removed', () => {
    expect(getShiftName({ shiftDefs: [{ id: 'sh_1', name: 'Open' }] }, 'sh_gone')).toBe('Removed shift');
  });

  it('makes new ids that are distinct and prefixed', () => {
    const ids = new Set(Array.from({ length: 50 }, createShiftId));

    expect(ids.size).toBe(50);
    ids.forEach((id) => expect(id).toMatch(/^sh_[a-z0-9]{12}$/i));
  });

  it('keeps the id of a shift that already exists under the same name when building from names', () => {
    const existing = [{ id: 'sh_close', name: 'Close', start: '', end: '' }];
    const built = buildShiftDefs([{ name: 'Lunch', start: '11:00' }, { name: 'Close', start: '16:00' }], existing);

    expect(built[1]).toEqual({ id: 'sh_close', name: 'Close', start: '16:00', end: '' });
    expect(built[0].id).not.toBe('sh_close');
    expect(built[0].id).toMatch(/^sh_/);
  });
});

describe('shift times', () => {
  it('formats a full range in compact restaurant style', () => {
    expect(formatShiftTimeRange({ startTime: '11:00', endTime: '16:00' })).toBe('11a–4p');
    expect(formatShiftTimeRange({ startTime: '13:30', endTime: '23:00' })).toBe('1:30p–11p');
  });

  it('formats a one-sided or missing range without inventing the other end', () => {
    expect(formatShiftTimeRange({ startTime: '09:00', endTime: '' })).toBe('9a');
    expect(formatShiftTimeRange({ startTime: '', endTime: '17:00' })).toBe('5p');
    expect(formatShiftTimeRange({})).toBe('');
  });

  it('labels a shift with no end time by its start alone', () => {
    const settings = { shiftDefs: [{ id: 'sh_1', name: 'Close', start: '16:00', end: '' }] };

    expect(getShiftTime(settings, 'sh_1')).toEqual({ startTime: '16:00', endTime: '' });
    expect(formatShiftLabel(settings, 'sh_1')).toBe('Close · 4p');
  });

  it('labels a shift with its range only when one is set', () => {
    const settings = { shiftDefs: [{ id: 'sh_1', name: 'Open', start: '06:00', end: '11:00' }, { id: 'sh_2', name: 'Mid' }] };

    expect(formatShiftLabel(settings, 'sh_1')).toBe('Open · 6a–11a');
    expect(formatShiftLabel(settings, 'sh_2')).toBe('Mid');
  });

  describe('per-day times', () => {
    const withDays = {
      shiftDefs: [{
        id: 'sh_close',
        name: 'Close',
        start: '18:00',
        end: '23:00',
        byDay: {
          Friday: { start: '20:00', end: '02:00' },
          Saturday: { start: '', end: '02:00' },
          Monday: { start: '', end: '' },
        },
      }],
    };

    it('keeps only the days that actually differ, dropping empty ones', () => {
      const [close] = normalizeShiftDefs(withDays.shiftDefs);

      expect(Object.keys(close.byDay)).toEqual(['Friday', 'Saturday']);
      expect(close.byDay.Friday).toEqual({ start: '20:00', end: '02:00' });
    });

    it('has no byDay key at all for a shift without per-day times', () => {
      expect(normalizeShiftDefs([{ id: 'a', name: 'Close', start: '18:00', end: '23:00' }])[0])
        .toEqual({ id: 'a', name: 'Close', start: '18:00', end: '23:00' });
    });

    it('falls back to the usual time per field, and only when a day is asked for', () => {
      expect(getShiftTime(withDays, 'sh_close')).toEqual({ startTime: '18:00', endTime: '23:00' });
      expect(getShiftTime(withDays, 'sh_close', 'Tuesday')).toEqual({ startTime: '18:00', endTime: '23:00' });
      expect(getShiftTime(withDays, 'sh_close', 'Friday')).toEqual({ startTime: '20:00', endTime: '02:00' });
      // Saturday changes only the end; the start falls back to the usual one.
      expect(getShiftTime(withDays, 'sh_close', 'Saturday')).toEqual({ startTime: '18:00', endTime: '02:00' });
    });

    it('labels a shift with that day\'s times', () => {
      expect(formatShiftLabel(withDays, 'sh_close')).toBe('Close · 6p–11p');
      expect(formatShiftLabel(withDays, 'sh_close', 'Friday')).toBe('Close · 8p–2a');
    });
  });
});
