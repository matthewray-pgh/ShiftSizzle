import { describe, expect, it } from 'vitest';

import { DAYS, DEFAULT_SHIFT_DEFS, getActiveShiftDefs, normalizeShiftDefs } from './AppState';
import {
  SETUP_TEMPLATES,
  addPerson,
  describeBreakdown,
  estimatePeopleNeeded,
  mainRoleForShift,
  removePerson,
  teamCapacity,
  weeklyShiftCount,
  buildTemplateOperatingHours,
  buildTemplateRoleCoverage,
  getSetupTemplate,
  settingsFromTemplate,
} from './setupTemplates';

describe('setupTemplates', () => {
  it('exposes a non-empty picker list with roles and shift types', () => {
    expect(SETUP_TEMPLATES.length).toBeGreaterThan(0);

    SETUP_TEMPLATES.forEach((template) => {
      expect(template.id).toBeTruthy();
      expect(template.label).toBeTruthy();
      expect(template.roles.length).toBeGreaterThan(0);
      expect(template.shiftTypes.length).toBeGreaterThan(0);
    });
  });

  it('includes a pizza / delivery template with a driver role', () => {
    const pizza = SETUP_TEMPLATES.find((template) => template.id === 'pizza-delivery');

    expect(pizza).toBeTruthy();
    expect(pizza.roles).toContain('Driver');

    const payload = settingsFromTemplate('pizza-delivery', { currentSettings: {} });
    const dinner = payload.shiftDefs.find((def) => def.name === 'Dinner').id;
    expect(payload.roleCoverage.Driver.Wednesday[dinner]).toBeGreaterThan(0);
  });

  it('expands weekday/weekend hours and honors closed days', () => {
    const hours = buildTemplateOperatingHours({
      weekday: { openTime: '09:00', closeTime: '17:00' },
      weekend: { openTime: '10:00', closeTime: '15:00' },
      closedDays: ['Monday'],
    });

    expect(Object.keys(hours)).toEqual(DAYS);
    expect(hours.Monday).toEqual({ isOpen: false, openTime: '', closeTime: '' });
    expect(hours.Wednesday).toEqual({ isOpen: true, openTime: '09:00', closeTime: '17:00' });
    expect(hours.Saturday).toEqual({ isOpen: true, openTime: '10:00', closeTime: '15:00' });
  });

  it('zeroes coverage on closed days but keeps the intent on open days', () => {
    const operatingHours = buildTemplateOperatingHours({
      weekday: { openTime: '09:00', closeTime: '17:00' },
      closedDays: ['Sunday'],
    });
    const coverage = buildTemplateRoleCoverage({ Server: { Open: 2, Close: 3 } }, operatingHours);

    expect(coverage.Server.Wednesday).toEqual({ Open: 2, Close: 3 });
    expect(coverage.Server.Sunday).toEqual({ Open: 0, Close: 0 });
  });

  it('builds a full settings payload from a template id', () => {
    const payload = settingsFromTemplate('cafe', { currentSettings: {} });

    expect(payload.shiftDefs.map((def) => def.name)).toEqual(getSetupTemplate('cafe').shiftTypes);
    expect(payload.shiftDefs[0]).toEqual({
      id: payload.shiftDefs[0].id,
      name: 'Opening',
      start: getSetupTemplate('cafe').shiftTimes.Opening.startTime,
      end: '',
    });
    expect(payload.teamRoles).toEqual(getSetupTemplate('cafe').teamRoles);
    expect(payload.weekStartsOn).toBe('Monday');
    expect(Object.keys(payload.operatingHours)).toEqual(DAYS);

    const hasDemand = payload.teamRoles.some((role) =>
      DAYS.some((day) => payload.shiftDefs.some((def) => payload.roleCoverage[role][day][def.id] > 0)));
    expect(hasDemand).toBe(true);
  });

  it('keeps the ids of shifts the business already has when a template is re-applied', () => {
    const first = settingsFromTemplate('cafe', { currentSettings: {} });
    const again = settingsFromTemplate('cafe', { currentSettings: { shiftDefs: first.shiftDefs } });

    expect(again.shiftDefs.map((def) => def.id)).toEqual(first.shiftDefs.map((def) => def.id));
  });

  it('keeps an established week start and honors an explicit override', () => {
    expect(settingsFromTemplate('retail', { currentSettings: { weekStartsOn: 'Sunday' } }).weekStartsOn).toBe('Sunday');
    expect(settingsFromTemplate('retail', { currentSettings: { weekStartsOn: 'Sunday' }, weekStartsOn: 'Wednesday' }).weekStartsOn).toBe('Wednesday');
  });

  it('returns null for an unknown template id', () => {
    expect(settingsFromTemplate('does-not-exist')).toBeNull();
    expect(getSetupTemplate('does-not-exist')).toBeNull();
  });

  it('starts every template lean: a few dozen shifts a week', () => {
    const fresh = { shiftDefs: normalizeShiftDefs(DEFAULT_SHIFT_DEFS) };
    const totals = Object.fromEntries(SETUP_TEMPLATES.map(({ id }) => {
      const payload = settingsFromTemplate(id, { currentSettings: fresh });
      return [id, weeklyShiftCount(payload.roleCoverage, payload.operatingHours)];
    }));

    expect(totals).toEqual({
      'full-service-restaurant': 35,
      cafe: 28,
      bar: 30,
      'quick-service': 35,
      'pizza-delivery': 35,
      retail: 21,
    });
  });

  it('never asks for an end time and never says "open shift"', () => {
    SETUP_TEMPLATES.forEach(({ id, description }) => {
      expect(Object.values(getSetupTemplate(id).shiftTimes).every((times) => times.endTime === '')).toBe(true);
      expect(description).not.toMatch(/open shift/i);
    });
  });

  it('keeps the database\'s default ids when a fresh location renames Open, Mid and Close', () => {
    const fresh = { shiftDefs: normalizeShiftDefs(DEFAULT_SHIFT_DEFS) };
    const payload = settingsFromTemplate('full-service-restaurant', { currentSettings: fresh });

    expect(payload.shiftDefs.map((def) => [def.name, def.id])).toEqual([
      ['Opening', 'sh_open'], ['Midday', 'sh_mid'], ['Closing', 'sh_close'],
    ]);
  });

  it('gives a shift name the same id at every location in the organisation', () => {
    const fresh = { shiftDefs: normalizeShiftDefs(DEFAULT_SHIFT_DEFS) };
    const first = settingsFromTemplate('pizza-delivery', { currentSettings: { shiftDefs: [{ id: 'sh_brunch', name: 'Brunch' }] } });
    const second = settingsFromTemplate('pizza-delivery', { currentSettings: fresh, orgShiftDefs: first.shiftDefs });

    const activeIds = (defs) => getActiveShiftDefs(defs).map((def) => def.id);

    expect(activeIds(second.shiftDefs)).toEqual(activeIds(first.shiftDefs));
    // Each location keeps its own replaced shifts, marked removed.
    expect(first.shiftDefs.filter((def) => def.removed).map((def) => def.id)).toEqual(['sh_brunch']);
    expect(second.shiftDefs.filter((def) => def.removed).map((def) => def.id)).toEqual(['sh_open', 'sh_mid', 'sh_close']);
  });
});

describe('people needed per shift', () => {
  const roles = ['Manager', 'Server', 'Host', 'Bartender', 'Cook'];

  it('picks the role with the most people, the first role on a tie', () => {
    expect(mainRoleForShift({ Server: 1, Cook: 2 }, roles)).toBe('Cook');
    expect(mainRoleForShift({ Server: 1, Cook: 1 }, roles)).toBe('Server');
    expect(mainRoleForShift({}, roles)).toBe('Manager');
  });

  it('adds to the main role and removes in reverse role order', () => {
    expect(addPerson({ Server: 1, Cook: 1 }, roles)).toEqual({ Server: 2, Cook: 1 });
    expect(removePerson({ Server: 2, Cook: 1 }, roles)).toEqual({ Server: 2, Cook: 0 });
    expect(removePerson({ Server: 2, Cook: 0 }, roles)).toEqual({ Server: 1, Cook: 0 });
    expect(removePerson({}, roles)).toEqual({});
  });

  it('describes the breakdown in role order, leaving out empty roles', () => {
    expect(describeBreakdown({ Cook: 1, Server: 1, Host: 0 }, roles)).toBe('Server 1 · Cook 1');
  });

  it('estimates people from the usual shifts per person, rounding up', () => {
    expect(estimatePeopleNeeded(35, 5)).toBe(7);
    expect(estimatePeopleNeeded(35, 4)).toBe(9);
    expect(estimatePeopleNeeded(0, 5)).toBe(0);
  });

  it('adds up what the team can cover from each person\'s own limit, counting 0 as nothing', () => {
    expect(teamCapacity([{ shiftsPerWeek: 5 }, { shiftsPerWeek: 4 }, { shiftsPerWeek: 0 }, { shiftsPerWeek: 8 }])).toBe(17);
    expect(teamCapacity([])).toBe(0);
  });
});
