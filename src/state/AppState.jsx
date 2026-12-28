import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from "react";

import { useAuth } from "./AuthState";
import { buildCallOutId, buildScheduleRecordId } from "./scheduleRecordId";
import {
  deleteScheduleRecordRow,
  fetchOrgBundle,
  fetchOtherLocationShiftCounts,
  subscribeToOrgChanges,
  updateOrganizationSettings,
  upsertAvailabilityRow,
  upsertCallOutRow,
  upsertEmployeeRow,
  upsertLocationRow,
  upsertScheduleRecordRow,
} from "./supabaseSync";

const AUTOSAVE_DEBOUNCE_MS = 2000;
// How long to wait after the last local edit before pushing it to Supabase.
// One debounce covers every mutation uniformly (a single employee edit and a
// burst of assignment-cell clicks alike) rather than tuning per action type.
const SYNC_DEBOUNCE_MS = 800;

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
// A shift is { id, name, start, end, byDay? }. The id is what every other
// record stores (availability, coverage, requirements, assignments,
// call-outs); the name is only for display, so renaming a shift changes how
// every week reads, past ones included. `start` and `end` are "HH:MM" or ""
// (the end is optional). `byDay` holds only the days whose times differ,
// e.g. { Saturday: { start: "17:00", end: "" } }, each field falling back
// to the usual time when blank.
//
// Every location starts with these; the ids match the database default for
// locations.shift_defs (migration 0011).
export const DEFAULT_SHIFT_DEFS = Object.freeze([
  Object.freeze({ id: "sh_open", name: "Open", start: "", end: "" }),
  Object.freeze({ id: "sh_mid", name: "Mid", start: "", end: "" }),
  Object.freeze({ id: "sh_close", name: "Close", start: "", end: "" }),
]);
const DEFAULT_SHIFT_IDS = Object.freeze(DEFAULT_SHIFT_DEFS.map((def) => def.id));

export const BASE_TEAM_ROLES = Object.freeze({
  MANAGER: "Manager",
  SERVER: "Server",
  HOST: "Host",
  BARTENDER: "Bartender",
  COOK: "Cook",
});

// Seeded into a new org's editable team-roles list. Every one of these can
// later be removed in Settings (as long as no employee or saved schedule
// still references it) — they are starting defaults, not fixed roles.
export const DEFAULT_TEAM_ROLES = Object.freeze(Object.values(BASE_TEAM_ROLES));

const DEFAULT_SHIFTS_PER_WEEK = 5;
const DATE_FORMATTER = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const YEAR_FORMATTER = new Intl.DateTimeFormat("en-US", { year: "numeric" });
// Blank until the owner configures them in Settings — a new org shouldn't
// silently inherit guessed hours it never confirmed.
const DEFAULT_OPERATING_HOURS = Object.fromEntries(
  DAYS.map((day) => [
    day,
    {
      isOpen: false,
      openTime: "",
      closeTime: "",
    },
  ])
);

const getUniqueValues = (values = []) => {
  const normalizedValues = values
    .map((value) => `${value ?? ""}`.trim())
    .filter(Boolean);

  return Array.from(new Set(normalizedValues));
};

const cleanShiftTime = (value) => (typeof value === "string" ? value.trim() : "");

export const createShiftId = () => {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;

  return `sh_${random.replace(/[^a-z0-9]/gi, "").slice(0, 12)}`;
};

// Cleans a shift list: drops entries with no id or no name, and repeats of
// an id (the first one wins). A shift taken out of setup stays in the list
// with `removed: true`, keeping its id, name and times, so past weeks still
// show its name and adding it back by name reuses its id. Shifts in use come
// first, in their order, then removed ones. Names are unique among shifts in
// use, and among removed ones; a removed shift may share a name with one in
// use (one was renamed to the other's old name). With no shift in use the
// list falls back to the defaults, so a location always has at least one.
export const normalizeShiftDefs = (shiftDefs = []) => {
  const seenIds = new Set();
  const activeNames = new Set();
  const removedNames = new Set();
  const cleaned = (Array.isArray(shiftDefs) ? shiftDefs : []).flatMap((def) => {
    const id = typeof def?.id === "string" ? def.id.trim() : "";
    const name = `${def?.name ?? ""}`.trim();
    const removed = def?.removed === true;
    const names = removed ? removedNames : activeNames;

    if (!id || !name || seenIds.has(id) || names.has(name)) {
      return [];
    }

    seenIds.add(id);
    names.add(name);

    const byDay = Object.fromEntries(
      DAYS
        .map((day) => [day, { start: cleanShiftTime(def.byDay?.[day]?.start), end: cleanShiftTime(def.byDay?.[day]?.end) }])
        .filter(([, times]) => times.start || times.end)
    );

    return [{
      id,
      name,
      start: cleanShiftTime(def.start),
      end: cleanShiftTime(def.end),
      ...(Object.keys(byDay).length ? { byDay } : {}),
      ...(removed ? { removed: true } : {}),
    }];
  });
  const active = cleaned.filter((def) => !def.removed);
  const removed = cleaned.filter((def) => def.removed);

  if (active.length) {
    return [...active, ...removed];
  }

  const defaults = DEFAULT_SHIFT_DEFS.map((def) => ({ ...def }));
  const defaultIds = new Set(defaults.map((def) => def.id));

  return [...defaults, ...removed.filter((def) => !defaultIds.has(def.id))];
};

// The shifts in use, in display order: what setup, Settings, the builder,
// the fill panel, new weeks, auto-fill and the AI work with.
export const getActiveShiftDefs = (shiftDefs = []) => normalizeShiftDefs(shiftDefs).filter((def) => !def.removed);

export const getShiftDefs = (settings = {}) => getActiveShiftDefs(settings.shiftDefs);

// Every shift the location has had, removed ones included: for showing the
// saved name of a shift in a past week, and for keeping availability so it
// links up again if the shift is added back.
export const getAllShiftDefs = (settings = {}) => normalizeShiftDefs(settings.shiftDefs);

// A location's "usual shifts per person per week": a whole number from 1 to
// 7, 5 when unset. Setup uses it to estimate how many people are needed and
// as the starting weekly limit for new people; each person's own
// shiftsPerWeek still wins (migration 0013).
export const DEFAULT_USUAL_SHIFTS_PER_WEEK = 5;

export const normalizeUsualShiftsPerWeek = (value) => {
  const number = Math.round(Number(value));

  return Number.isFinite(number) && number >= 1 ? Math.min(7, number) : DEFAULT_USUAL_SHIFTS_PER_WEEK;
};

export const getUsualShiftsPerWeek = (settings = {}) => normalizeUsualShiftsPerWeek(settings.usualShiftsPerWeek);

// The ids of the current location's shifts, in display order.
export const getShiftTypes = (settings = {}) => getShiftDefs(settings).map((def) => def.id);

// Availability keeps removed shifts too, so it links up again when one is
// added back. Nothing schedules a removed shift, so it is never used.
const getAvailabilityShiftIds = (settings = {}) => getAllShiftDefs(settings).map((def) => def.id);

export const getShiftName = (settings = {}, shiftId = "") =>
  getAllShiftDefs(settings).find((def) => def.id === shiftId)?.name ?? "Removed shift";

// The most shifts a location can have in use (setup caps at this). Removed
// shifts don't count.
export const MAX_SHIFTS = 5;

// True while a location still has exactly the starting Open, Mid and Close
// (same ids, same names, same order) — i.e. nobody has renamed, added or
// removed a shift yet. Times don't matter.
const hasUntouchedDefaultShifts = (shiftDefs) => {
  const defs = normalizeShiftDefs(shiftDefs);
  // (A removed shift means something was changed: `defs` is then longer.)

  return defs.length === DEFAULT_SHIFT_DEFS.length
    && defs.every((def, index) => def.id === DEFAULT_SHIFT_DEFS[index].id && def.name === DEFAULT_SHIFT_DEFS[index].name);
};

// Every shift definition across the organisation's locations, for
// buildShiftDefs' `orgDefs`.
export const getOrgShiftDefs = (state = {}) => [
  ...(state.locations ?? []).flatMap((location) => location.shiftDefs ?? []),
  ...(state.settings?.shiftDefs ?? []),
];

// Builds a shift list from named entries ({ id?, name, start?, end?,
// byDay? }). Used when a template, the setup assistant or the setup wizard
// replaces a location's shift list. Each entry's id, first match wins:
//   1. the entry's own id (an existing shift being renamed keeps its id);
//   2. a shift with the same name at this location (`existingDefs`);
//   3. a shift with the same name anywhere in the organisation (`orgDefs`),
//      so "Opening" means the same shift at every location;
//   4. while this location still has the untouched Open, Mid and Close, the
//      default id in the same position (sh_open, sh_mid, sh_close — what
//      create_location gives a new location), so renaming them during setup
//      keeps the ids the database started with;
//   5. a new id.
// An id is never used twice in one list. A removed shift (`removed: true`)
// counts for rule 2, so adding one back by name reuses its id and clears the
// flag. Every shift at this location that isn't in `entries` is kept,
// marked removed, after the entries.
export const buildShiftDefs = (entries = [], existingDefs = [], orgDefs = []) => {
  const byName = (defs) => {
    const map = new Map();
    (Array.isArray(defs) ? defs : []).forEach((def) => {
      const name = `${def?.name ?? ""}`.trim();
      const id = typeof def?.id === "string" ? def.id.trim() : "";
      if (name && id && !map.has(name)) map.set(name, id);
    });
    return map;
  };
  const existing = normalizeShiftDefs(existingDefs);
  // In-use shifts come first in `existing`, so a name shared by an in-use
  // and a removed shift maps to the in-use one.
  const localIdByName = byName(existing);
  const orgIdByName = byName(orgDefs);
  const keepDefaultIds = hasUntouchedDefaultShifts(existingDefs);
  const used = new Set();
  const take = (id) => {
    if (!id || used.has(id)) return null;
    used.add(id);
    return id;
  };

  const built = entries.map((entry, index) => {
    const { removed: _removed, ...rest } = entry ?? {};
    const name = `${rest.name ?? ""}`.trim();
    const id = take(typeof rest.id === "string" ? rest.id.trim() : "")
      ?? take(localIdByName.get(name))
      ?? take(orgIdByName.get(name))
      ?? (keepDefaultIds ? take(DEFAULT_SHIFT_IDS[index]) : null)
      ?? take(createShiftId());

    return { ...rest, name, id };
  });
  const leftOver = existing
    .filter((def) => !used.has(def.id))
    .map((def) => ({ ...def, removed: true }));

  return normalizeShiftDefs([...built, ...leftOver]);
};

// The time range for one shift, optionally on a specific day: a day's own
// time wins per field, otherwise the usual time, otherwise empty.
export const getShiftTime = (settings = {}, shiftId = "", day = "") => {
  const def = getAllShiftDefs(settings).find((entry) => entry.id === shiftId);
  const override = day ? def?.byDay?.[day] : null;

  return {
    startTime: (override && override.start) || def?.start || "",
    endTime: (override && override.end) || def?.end || "",
  };
};

// "13:30" -> "1:30p", "11:00" -> "11a", "" -> "".
const formatClockPart = (value = "") => {
  const trimmed = `${value}`.trim();

  if (!/^\d{1,2}:\d{2}$/.test(trimmed)) {
    return "";
  }

  const [hoursText, minutesText] = trimmed.split(":");
  const hours = Number(hoursText);
  const minutes = Number(minutesText);

  if (!Number.isFinite(hours) || hours > 23 || minutes > 59) {
    return "";
  }

  const period = hours >= 12 ? "p" : "a";
  const hour12 = hours % 12 || 12;

  return minutes ? `${hour12}:${`${minutes}`.padStart(2, "0")}${period}` : `${hour12}${period}`;
};

// "" when neither end is set, "11a–4p" when both are, or the one that's set.
export const formatShiftTimeRange = (shiftTime = {}) => {
  const start = formatClockPart(shiftTime?.startTime ?? "");
  const end = formatClockPart(shiftTime?.endTime ?? "");

  if (start && end) {
    return `${start}–${end}`;
  }

  return start || end || "";
};

// "Mid" or, when a time is set, "Mid · 11a–4p" (or "Mid · 11a" with no end
// time). Pass `day` to pick up that day's own times.
export const formatShiftLabel = (settings = {}, shiftId = "", day = "") => {
  const name = getShiftName(settings, shiftId);
  const range = formatShiftTimeRange(getShiftTime(settings, shiftId, day));

  return range ? `${name} · ${range}` : name;
};

// The org's configured team-roles list, unioned with any role an employee
// still holds — so a role that's in use never silently drops out of
// scheduling even if it was removed from the Settings list.
export const getTeamRoles = (settings = {}, employees = []) => {
  const configured = getUniqueValues(settings.teamRoles ?? []);
  const list = configured.length ? configured : [...DEFAULT_TEAM_ROLES];

  return getUniqueValues([
    ...list,
    ...employees.flatMap((employee) => employee.roles ?? []),
  ]);
};

// Legacy settings stored team roles as an implicit base list plus a
// custom-only `additionalTeamRoles`; fold that into the single flat list.
const legacyTeamRoles = (additionalTeamRoles = []) =>
  getUniqueValues([...DEFAULT_TEAM_ROLES, ...additionalTeamRoles]);

// Used only when a hydrated bundle has no real `locations` row (a backend
// that hasn't run migration 0007_locations.sql yet) — see normalizeLocation.
const DEFAULT_LOCATION_ID = 'default-location';

// A location holds the same operational fields `settings` used to hold
// directly (shiftDefs/teamRoles/weekStartsOn/operatingHours/roleCoverage) — normalized the same way, just per-location instead of
// per-org. `settings` itself becomes a merged view: account-level fields
// (businessName, publishNotifications) plus the current location's fields.
const normalizeLocation = (location = {}) => {
  const shiftDefs = normalizeShiftDefs(location.shiftDefs);
  const shiftTypes = shiftDefs.filter((def) => !def.removed).map((def) => def.id);
  const teamRolesConfigured = getUniqueValues(location.teamRoles ?? []);
  const teamRoles = teamRolesConfigured.length ? teamRolesConfigured : [...DEFAULT_TEAM_ROLES];

  return {
    id: location.id || DEFAULT_LOCATION_ID,
    name: location.name || 'Main location',
    address: location.address ?? '',
    shiftDefs,
    teamRoles,
    roleCoverage: normalizeRoleCoverage(location.roleCoverage, teamRoles, shiftTypes),
    weekStartsOn: DAYS.includes(location.weekStartsOn) ? location.weekStartsOn : "",
    operatingHours: normalizeOperatingHours(location.operatingHours),
    usualShiftsPerWeek: normalizeUsualShiftsPerWeek(location.usualShiftsPerWeek),
    isArchived: Boolean(location.isArchived),
  };
};

// Projects a location's fields onto a settings object — this is how
// `settings` (the merged view every existing reader relies on) gets built
// from account fields + whichever location is current.
const applyLocationToSettings = (settings, location) => ({
  ...settings,
  locationName: location.name,
  shiftDefs: location.shiftDefs,
  teamRoles: location.teamRoles,
  weekStartsOn: location.weekStartsOn,
  operatingHours: location.operatingHours,
  roleCoverage: location.roleCoverage,
  usualShiftsPerWeek: location.usualShiftsPerWeek,
});

// The reverse: lifts a (post-normalizeSettings) settings object's
// location-scoped slice back onto the location record it came from — used
// after a Settings save so the edit sticks to the right location rather
// than only living in the transient `settings` merge.
const applySettingsToLocation = (location, settings) => normalizeLocation({
  ...location,
  name: settings.locationName,
  shiftDefs: settings.shiftDefs,
  teamRoles: settings.teamRoles,
  weekStartsOn: settings.weekStartsOn,
  operatingHours: settings.operatingHours,
  roleCoverage: settings.roleCoverage,
  usualShiftsPerWeek: settings.usualShiftsPerWeek,
});

// The roster visible at the current location: home-rostered there, plus
// anyone explicitly granted shared access. With zero or one location this
// is every employee — identical to today's org-wide behavior.
export const getLocationEmployees = (state) => {
  if (!state.currentLocationId) {
    return state.employees;
  }

  return state.employees.filter((employee) =>
    employee.locationId === state.currentLocationId
    || (employee.sharedLocationIds ?? []).includes(state.currentLocationId));
};

// Saved schedule history scoped to the current location. With zero or one
// location this is every record — identical to today's org-wide behavior.
export const getLocationSchedules = (state) => {
  if (!state.currentLocationId) {
    return state.schedules;
  }

  return state.schedules.filter((entry) => entry.locationId === state.currentLocationId);
};

const createAvailability = (allowedShifts = DEFAULT_SHIFT_IDS) =>
  Object.fromEntries(DAYS.map((day) => [day, [...allowedShifts]]));

const createEmptyRequirements = (shiftTypes = DEFAULT_SHIFT_IDS) =>
  Object.fromEntries(
    DAYS.map((day) => [
      day,
      Object.fromEntries(shiftTypes.map((shift) => [shift, 0])),
    ])
  );

const getDayIndex = (day) => DAYS.indexOf(day);

const getWeekEndDay = (weekStartsOn) => {
  const startIndex = getDayIndex(weekStartsOn);

  if (startIndex === -1) {
    return "";
  }

  return DAYS[(startIndex + 6) % DAYS.length];
};

const getDateFromISO = (value) => {
  if (!value) {
    return null;
  }

  const date = new Date(`${value}T00:00:00`);

  return Number.isNaN(date.getTime()) ? null : date;
};

const formatISODate = (date) => {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");

  return `${year}-${month}-${day}`;
};

// Shift an ISO yyyy-mm-dd date by `weeks` seven-day steps (may be negative).
export const addWeeks = (startDateValue, weeks) => {
  const date = getDateFromISO(startDateValue);

  if (!date) {
    return "";
  }

  date.setDate(date.getDate() + weeks * 7);

  return formatISODate(date);
};

export const buildWeekRange = (startDateValue, weekStartsOn) => {
  const startDate = getDateFromISO(startDateValue);

  if (!startDate || !weekStartsOn) {
    return { startDate: "", endDate: "", weekLabel: "" };
  }

  const expectedStartIndex = getDayIndex(weekStartsOn);

  if (expectedStartIndex === -1 || DAYS[startDate.getDay()] !== weekStartsOn) {
    return { startDate: startDateValue, endDate: "", weekLabel: "" };
  }

  const endDate = new Date(startDate);
  endDate.setDate(startDate.getDate() + 6);

  return {
    startDate: startDateValue,
    endDate: formatISODate(endDate),
    weekLabel: `${DATE_FORMATTER.format(startDate)} - ${DATE_FORMATTER.format(endDate)}, ${YEAR_FORMATTER.format(endDate)}`,
  };
};

// Finds the start date of the week containing referenceDate, given which
// day of the week schedules start on — used to find "this week" regardless
// of which week happens to be loaded live in the Scheduler canvas.
export const getCurrentWeekStartDate = (weekStartsOn, referenceDate = new Date()) => {
  const startIndex = getDayIndex(weekStartsOn);

  if (startIndex === -1) {
    return "";
  }

  const diff = (referenceDate.getDay() - startIndex + 7) % 7;
  const start = new Date(referenceDate);
  start.setDate(referenceDate.getDate() - diff);

  return formatISODate(start);
};

const inferWeekStartsOn = (settings = {}, schedule = {}) => {
  if (DAYS.includes(settings.weekStartsOn)) {
    return settings.weekStartsOn;
  }

  const startDate = getDateFromISO(schedule.startDate);

  return startDate ? DAYS[startDate.getDay()] : "";
};

const normalizeAvailability = (availability = {}, shiftTypes = DEFAULT_SHIFT_IDS) =>
  Object.fromEntries(
    DAYS.map((day) => {
      const currentAvailability = availability?.[day];

      if (!Array.isArray(currentAvailability)) {
        return [day, [...shiftTypes]];
      }

      return [day, getUniqueValues(currentAvailability).filter((shift) => shiftTypes.includes(shift))];
    })
  );

const normalizeRequirements = (
  requirements = {},
  shiftTypes = DEFAULT_SHIFT_IDS,
  operatingHours = normalizeOperatingHours()
) =>
  Object.fromEntries(
    DAYS.map((day) => [
      day,
      Object.fromEntries(
        shiftTypes.map((shift) => [
          shift,
          operatingHours[day]?.isOpen ? Math.max(0, Number(requirements?.[day]?.[shift]) || 0) : 0,
        ])
      ),
    ])
  );

// The coverage template (settings.roleCoverage): how many of each role a
// given day + shift needs, entered once in Settings. Unlike weekly
// requirements it is NOT zeroed for closed days — reopening a day should
// restore the manager's intent — and it carries no per-week state.
const normalizeCoverageGrid = (grid = {}, shiftTypes = DEFAULT_SHIFT_IDS) =>
  Object.fromEntries(
    DAYS.map((day) => [
      day,
      Object.fromEntries(
        shiftTypes.map((shift) => [shift, Math.max(0, Number(grid?.[day]?.[shift]) || 0)])
      ),
    ])
  );

export const normalizeRoleCoverage = (
  roleCoverage = {},
  teamRoles = [],
  shiftTypes = DEFAULT_SHIFT_IDS
) =>
  Object.fromEntries(
    teamRoles.map((role) => [role, normalizeCoverageGrid(roleCoverage?.[role], shiftTypes)])
  );

const roleCoverageHasDemand = (roleCoverage = {}) =>
  Object.values(roleCoverage).some((grid) =>
    Object.values(grid ?? {}).some((dayGrid) =>
      Object.values(dayGrid ?? {}).some((count) => Number(count) > 0)
    )
  );

const normalizeRoleRequirements = (
  roleRequirements = {},
  teamRoles = [],
  shiftTypes = DEFAULT_SHIFT_IDS,
  operatingHours = normalizeOperatingHours()
) =>
  Object.fromEntries(
    teamRoles.map((role) => [
      role,
      normalizeRequirements(roleRequirements?.[role] ?? createEmptyRequirements(shiftTypes), shiftTypes, operatingHours),
    ])
  );

// Normalizes ONE role's assignment bucket: { [employeeId]: { [day]: [shift, ...] } }.
const normalizeRoleAssignments = (
  assignments = {},
  employees = [],
  shiftTypes = DEFAULT_SHIFT_IDS,
  operatingHours = normalizeOperatingHours()
) =>
  Object.fromEntries(
    employees.map((employee) => [
      employee.id,
      Object.fromEntries(
        DAYS.map((day) => [
          day,
          operatingHours[day]?.isOpen
            ? getUniqueValues(assignments?.[employee.id]?.[day] ?? []).filter((shift) => shiftTypes.includes(shift))
            : [],
        ])
      ),
    ])
  );

// Normalizes the full role-partitioned structure: { [role]: <role bucket> }.
// A scheduled shift always belongs to exactly one role's bucket — this is
// what lets an employee hold multiple roles without one shift silently
// counting toward more than one role's coverage.
const normalizeAssignments = (
  assignments = {},
  employees = [],
  teamRoles = [],
  shiftTypes = DEFAULT_SHIFT_IDS,
  operatingHours = normalizeOperatingHours()
) =>
  Object.fromEntries(
    teamRoles.map((role) => [
      role,
      normalizeRoleAssignments(assignments?.[role], employees, shiftTypes, operatingHours),
    ])
  );

const createEmptyRoleAssignments = (
  employees = [],
  operatingHours = normalizeOperatingHours()
) =>
  Object.fromEntries(
    employees.map((employee) => [
      employee.id,
      Object.fromEntries(
        DAYS.map((day) => [day, operatingHours[day]?.isOpen ? [] : []])
      ),
    ])
  );

const createEmptyAssignments = (
  employees = [],
  teamRoles = [],
  operatingHours = normalizeOperatingHours()
) =>
  Object.fromEntries(teamRoles.map((role) => [role, createEmptyRoleAssignments(employees, operatingHours)]));

// Replaces one role's assignment bucket wholesale — every other role's
// bucket is untouched, since each role's schedule lives independently now.
const setAssignmentsForRole = (
  assignments = {},
  role = "",
  employees = [],
  nextRoleAssignments = {},
  shiftTypes = DEFAULT_SHIFT_IDS,
  operatingHours = normalizeOperatingHours()
) => ({
  ...assignments,
  [role]: normalizeRoleAssignments(nextRoleAssignments, employees, shiftTypes, operatingHours),
});

const normalizeShiftsPerWeek = (employee = {}) => {
  const configuredShifts = Number(employee.shiftsPerWeek);

  if (Number.isFinite(configuredShifts)) {
    return Math.max(0, Math.round(configuredShifts));
  }

  const legacyPreferredHours = Number(employee.preferredHours);

  if (Number.isFinite(legacyPreferredHours) && legacyPreferredHours > 0) {
    return Math.max(1, Math.round(legacyPreferredHours / 8));
  }

  return DEFAULT_SHIFTS_PER_WEEK;
};

// Accepts either shape: a new-style `roles` array, or a legacy single
// `role` string (migrated to a one-item array).
const normalizeRoles = (employee = {}) => {
  if (Array.isArray(employee.roles) && employee.roles.length) {
    return getUniqueValues(employee.roles);
  }

  if (employee.role) {
    return [employee.role];
  }

  return [BASE_TEAM_ROLES.MANAGER];
};

const normalizeEmployee = (employee, shiftTypes = DEFAULT_SHIFT_IDS) => {
  const { role: _legacyRole, ...rest } = employee;

  return {
    ...rest,
    roles: normalizeRoles(employee),
    status: employee.status ?? "active",
    shiftsPerWeek: normalizeShiftsPerWeek(employee),
    availability: normalizeAvailability(employee.availability, shiftTypes),
  };
};

export const normalizeOperatingHours = (operatingHours = {}) =>
  Object.fromEntries(
    DAYS.map((day) => {
      const defaultHours = DEFAULT_OPERATING_HOURS[day];
      const configuredHours = operatingHours?.[day] ?? {};

      return [
        day,
        {
          isOpen: configuredHours.isOpen ?? defaultHours.isOpen,
          openTime: typeof configuredHours.openTime === "string" && configuredHours.openTime ? configuredHours.openTime : defaultHours.openTime,
          closeTime: typeof configuredHours.closeTime === "string" && configuredHours.closeTime ? configuredHours.closeTime : defaultHours.closeTime,
        },
      ];
    })
  );

// The seven days in the order the business's week runs, starting on the
// week-start day from Settings (Sunday when none is set yet). Use this
// wherever days are listed, not DAYS, which is always Sunday-first.
export const getWeekDays = (weekStartsOn = "") => {
  const start = DAYS.indexOf(weekStartsOn);

  return start <= 0 ? [...DAYS] : [...DAYS.slice(start), ...DAYS.slice(0, start)];
};

// `days` in week order.
export const sortDaysForWeek = (days = [], weekStartsOn = "") => {
  const order = getWeekDays(weekStartsOn);

  return [...days].sort((a, b) => order.indexOf(a) - order.indexOf(b));
};

// The open days, in week order.
export const getOpenDays = (settings = {}) => {
  const operatingHours = normalizeOperatingHours(settings.operatingHours);

  return getWeekDays(settings.weekStartsOn).filter((day) => operatingHours[day]?.isOpen);
};

// Sums one employee's assigned shifts across EVERY role bucket — a
// person's shiftsPerWeek cap is a total across all roles they work, not
// per-role.
const countAssignedShiftsForEmployee = (allAssignments = {}, employeeId, operatingHours = normalizeOperatingHours()) =>
  Object.values(allAssignments).reduce(
    (total, roleBucket) =>
      total + DAYS.reduce((dayTotal, day) => {
        if (!operatingHours[day]?.isOpen) {
          return dayTotal;
        }

        return dayTotal + ((roleBucket[employeeId]?.[day] ?? []).length);
      }, 0),
    0
  );

// Shifts a person has at the organisation's other locations in the loaded
// week, from other_location_shift_counts (migration 0014). Zero until the
// counts for this location and week have loaded.
export const getOtherLocationShiftCount = (state, employeeId, startDate = state?.schedule?.startDate) => {
  const loaded = state?.otherLocationShifts;

  if (!loaded || loaded.locationId !== state.currentLocationId || loaded.startDate !== startDate) {
    return 0;
  }

  return Math.max(0, Number(loaded.counts?.[employeeId]) || 0);
};

export const getOtherLocationShiftCounts = (state, startDate = state?.schedule?.startDate) => {
  const loaded = state?.otherLocationShifts;

  return loaded && loaded.locationId === state.currentLocationId && loaded.startDate === startDate
    ? loaded.counts ?? {}
    : {};
};

// "Maria would be on 6 of 5 shifts this week", or for a limit of 0,
// "Sam is set to 0 shifts a week". Limits warn and never block.
export const describeLimitWarning = (name = "", wouldBe = 0, limit = 0) => {
  const firstName = `${name}`.trim().split(/\s+/)[0] || "This person";

  return limit === 0
    ? `${firstName} is set to 0 shifts a week`
    : `${firstName} would be on ${wouldBe} of ${limit} shifts this week`;
};

// Auto-fill for one role. Fills one spot at a time, always choosing:
//   1. the day that is least filled so far (as a share of what it needs),
//   2. then the spot with the fewest people who could take it, so scarce
//      people aren't used up early,
//   3. then week order and shift order;
// and gives it to the eligible person with the fewest shifts so far, then
// someone who isn't working the day before or after, then roster order.
// Eligible means: holds the role, can work that shift that day, isn't
// working that day already (under any role: a second shift needs a
// manager's hand pick) and is under their weekly limit, counting every role
// and the other locations. A limit of 0 means never. No randomness, so the
// same inputs always give the same week.
const buildAssignments = (
  employees,
  role,
  requirements,
  allAssignments = {},
  shiftTypes = DEFAULT_SHIFT_IDS,
  operatingHours = normalizeOperatingHours(),
  { weekDays = DAYS, otherCounts = {} } = {}
) => {
  const assignments = Object.fromEntries(employees.map((employee) => [employee.id, {}]));
  const people = employees.filter(
    (employee) => (employee.roles ?? []).includes(role) && employee.status !== "archived"
  );
  const days = weekDays.filter((day) => operatingHours[day]?.isOpen);

  if (!people.length || !days.length) {
    return assignments;
  }

  const otherRoles = Object.fromEntries(
    Object.entries(allAssignments).filter(([otherRole]) => otherRole !== role)
  );
  const shiftCount = Object.fromEntries(people.map((person) => [
    person.id,
    countAssignedShiftsForEmployee(otherRoles, person.id, operatingHours) + (Number(otherCounts[person.id]) || 0),
  ]));
  const limit = Object.fromEntries(people.map((person) => [person.id, normalizeShiftsPerWeek(person)]));
  const worksOn = (personId, day) => Boolean(day)
    && ((assignments[personId][day] ?? []).length > 0
      || Object.values(otherRoles).some((bucket) => (bucket[personId]?.[day] ?? []).length > 0));

  const slots = days.flatMap((day, dayIndex) => shiftTypes.map((shift, shiftIndex) => ({
    day,
    dayIndex,
    shift,
    shiftIndex,
    needed: Math.max(0, Number(requirements[day]?.[shift]) || 0),
    filled: 0,
  }))).filter((slot) => slot.needed > 0);
  const dayNeeded = Object.fromEntries(days.map((day) => [day, 0]));
  const dayFilled = Object.fromEntries(days.map((day) => [day, 0]));
  slots.forEach((slot) => { dayNeeded[slot.day] += slot.needed; });

  const candidatesFor = (slot) => people.filter((person) =>
    (person.availability?.[slot.day] ?? []).includes(slot.shift)
    && !worksOn(person.id, slot.day)
    && shiftCount[person.id] < limit[person.id]);

  const compare = (a, b) => {
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) {
        return a[index] - b[index];
      }
    }
    return 0;
  };

  for (;;) {
    let best = null;

    slots.forEach((slot) => {
      if (slot.filled >= slot.needed) {
        return;
      }

      const candidates = candidatesFor(slot);

      if (!candidates.length) {
        return;
      }

      const key = [
        dayFilled[slot.day] / dayNeeded[slot.day],
        slot.filled / slot.needed,
        candidates.length,
        slot.dayIndex,
        slot.shiftIndex,
      ];

      if (!best || compare(key, best.key) < 0) {
        best = { slot, candidates, key };
      }
    });

    if (!best) {
      break;
    }

    const { slot, candidates } = best;
    const neighbours = [days[slot.dayIndex - 1], days[slot.dayIndex + 1]];
    const person = candidates
      .map((candidate, rosterIndex) => ({
        candidate,
        key: [
          shiftCount[candidate.id],
          neighbours.some((day) => worksOn(candidate.id, day)) ? 1 : 0,
          rosterIndex,
        ],
      }))
      .sort((a, b) => compare(a.key, b.key))[0].candidate;

    assignments[person.id][slot.day] = [...(assignments[person.id][slot.day] ?? []), slot.shift];
    shiftCount[person.id] += 1;
    slot.filled += 1;
    dayFilled[slot.day] += 1;
  }

  return assignments;
};

export const calculateScheduleReview = ({
  assignments = {},
  allAssignments = assignments,
  requirements = {},
  employees = [],
  selectedRole = "",
  shiftTypes = DEFAULT_SHIFT_IDS,
  operatingHours = normalizeOperatingHours(),
}) => {
  const roleEmployees = employees.filter(
    (employee) => employee.status !== "archived" && employee.roles.includes(selectedRole)
  );
  const openDays = DAYS.filter((day) => operatingHours[day]?.isOpen);

  const coverageGaps = openDays.flatMap((day) =>
    shiftTypes.flatMap((shift) => {
      const required = requirements?.[day]?.[shift] ?? 0;
      const assigned = roleEmployees.reduce(
        (count, employee) => count + ((assignments[employee.id]?.[day] ?? []).includes(shift) ? 1 : 0),
        0,
      );

      return assigned >= required
        ? []
        : [{ day, shift, open: required - assigned, required, assigned }];
    })
  );

  const shiftCapAlerts = roleEmployees
    .map((employee) => {
      const assigned = countAssignedShiftsForEmployee(allAssignments, employee.id, operatingHours);
      const maxShifts = normalizeShiftsPerWeek(employee);

      return assigned > maxShifts
        ? {
          employeeId: employee.id,
          employeeName: employee.name,
          assigned,
          maxShifts,
        }
        : null;
    })
    .filter(Boolean);

  const requiredSlots = openDays.reduce(
    (total, day) => total + shiftTypes.reduce((dayTotal, shift) => dayTotal + (requirements?.[day]?.[shift] ?? 0), 0),
    0,
  );
  const openSlots = coverageGaps.reduce((total, gap) => total + gap.open, 0);
  const assignedSlots = requiredSlots - openSlots;

  return {
    coverageGaps,
    shiftCapAlerts,
    metrics: {
      requiredSlots,
      assignedSlots,
      openSlots,
      roleEmployeeCount: roleEmployees.length,
      unresolvedIssueCount: coverageGaps.length + shiftCapAlerts.length,
    },
  };
};

const upsertScheduleRecord = (schedules = [], nextRecord) => {
  const existingIndex = schedules.findIndex((entry) => entry.id === nextRecord.id);

  if (existingIndex === -1) {
    return [{ ...nextRecord, createdAt: nextRecord.createdAt || nextRecord.savedAt }, ...schedules];
  }

  return schedules.map((entry, index) => (
    index === existingIndex ? { ...entry, ...nextRecord, createdAt: entry.createdAt } : entry
  ));
};

// The builder only shows shifts in use, so re-saving a week that has ended
// would drop what it saved for a shift removed since. This puts those
// entries back from the saved record, so the past week keeps them.
const keepRemovedShiftsFromPastRecord = (existingRecord, requirements, assignments, shiftTypes) => {
  const isRemoved = (shiftId) => !shiftTypes.includes(shiftId);
  const keptRequirements = { ...requirements };

  Object.entries(existingRecord.requirements ?? {}).forEach(([day, byShift]) => {
    const removedEntries = Object.entries(byShift ?? {}).filter(([shiftId]) => isRemoved(shiftId));

    if (removedEntries.length) {
      keptRequirements[day] = { ...(keptRequirements[day] ?? {}), ...Object.fromEntries(removedEntries) };
    }
  });

  const keptAssignments = { ...assignments };

  Object.entries(existingRecord.assignments ?? {}).forEach(([employeeId, days]) => {
    Object.entries(days ?? {}).forEach(([day, shiftIds]) => {
      const removedIds = (shiftIds ?? []).filter(isRemoved);

      if (removedIds.length) {
        const current = keptAssignments[employeeId]?.[day] ?? [];
        keptAssignments[employeeId] = {
          ...(keptAssignments[employeeId] ?? {}),
          [day]: [...current, ...removedIds.filter((shiftId) => !current.includes(shiftId))],
        };
      }
    });
  });

  return { requirements: keptRequirements, assignments: keptAssignments };
};

const buildScheduleRecordFromLiveSchedule = (schedule, role, employees, settings, status, timestamp, existingRecord = null, locationId = null) => {
  const shiftTypes = getShiftTypes(settings);
  const operatingHours = normalizeOperatingHours(settings.operatingHours);
  const liveRequirements = schedule.roleRequirements?.[role] ?? {};
  const liveAssignments = schedule.assignments?.[role] ?? {};
  const weekHasEnded = Boolean(schedule.endDate) && schedule.endDate < formatISODate(new Date());
  const { requirements, assignments: roleAssignments } = existingRecord && weekHasEnded
    ? keepRemovedShiftsFromPastRecord(existingRecord, liveRequirements, liveAssignments, shiftTypes)
    : { requirements: liveRequirements, assignments: liveAssignments };
  const review = calculateScheduleReview({
    assignments: roleAssignments,
    allAssignments: schedule.assignments,
    requirements,
    employees,
    selectedRole: role,
    shiftTypes,
    operatingHours,
  });

  return {
    id: buildScheduleRecordId(schedule.startDate, role),
    // Falls back to the existing record's locationId (or nothing) rather
    // than forcing it, so a resave under a null/unresolved currentLocationId
    // never silently reassigns a record to the wrong location.
    locationId: locationId ?? existingRecord?.locationId ?? null,
    weekLabel: schedule.weekLabel,
    startDate: schedule.startDate,
    endDate: schedule.endDate,
    role,
    status,
    requirements,
    assignments: roleAssignments,
    notes: schedule.notes,
    savedAt: timestamp,
    publishedAt: status === "published" ? timestamp : (existingRecord?.publishedAt ?? null),
    ...review,
  };
};

// A role "has signal" for a given week when there's either real demand entered
// or at least one assignment made — used to decide which roles get their own
// saved/published record so untouched roles don't clutter Schedule history.
const recordHasSignal = (entry = {}) => {
  const hasRequirement = Object.values(entry.requirements ?? {}).some((dayRequirements) =>
    Object.values(dayRequirements ?? {}).some((requiredCount) => Number(requiredCount) > 0)
  );

  if (hasRequirement) {
    return true;
  }

  return Object.values(entry.assignments ?? {}).some((employeeAssignments) =>
    Object.values(employeeAssignments ?? {}).some((assignedShifts) => (assignedShifts ?? []).length > 0)
  );
};

export const getRolesWithSignal = (state, teamRoles) =>
  teamRoles.filter((role) => {
    const requirements = state.schedule.roleRequirements?.[role] ?? {};
    const hasRequirement = Object.values(requirements).some((dayRequirements) =>
      Object.values(dayRequirements ?? {}).some((requiredCount) => Number(requiredCount) > 0)
    );

    if (hasRequirement) {
      return true;
    }

    const roleBucket = state.schedule.assignments?.[role] ?? {};

    return Object.values(roleBucket).some((employeeDays) =>
      Object.values(employeeDays ?? {}).some((shifts) => (shifts ?? []).length > 0)
    );
  });

// The manager's outstanding schedule work (§5), one entry per (week, role)
// that still needs attention: a role with signal whose saved record is
// either unpublished or still short-staffed. Fully-past weeks are dropped —
// a stale draft from last month shouldn't nag forever. This is what the
// nav badge counts and the dashboard "Resume schedule" card lists; the
// count is of distinct items, not raw open shifts.
export const getUnresolvedScheduleItems = (state, todayISO = formatISODate(new Date())) => {
  const totalsByWeek = new Map();
  const totalsFor = (startDate) => {
    if (!totalsByWeek.has(startDate)) {
      totalsByWeek.set(startDate, getWeekTotals(state, startDate, { today: todayISO }));
    }
    return totalsByWeek.get(startDate);
  };

  return getLocationSchedules(state)
    .filter((record) => recordHasSignal(record) && (!record.endDate || record.endDate >= todayISO))
    .map((record) => {
      const roleTotals = totalsFor(record.startDate).byRole[record.role];
      const openSlots = roleTotals?.spots ?? 0;
      const unpublished = record.status !== "published";

      if (!openSlots && !unpublished) {
        return null;
      }

      return {
        id: record.id,
        startDate: record.startDate,
        weekLabel: record.weekLabel,
        role: record.role,
        openSlots,
        unpublished,
        firstGapDay: roleTotals?.firstSpotDay ?? null,
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : a.role.localeCompare(b.role)));
};

// Whether the org has the four things a schedule needs, plus a per-step
// breakdown for the checklist that gates the builder and the dashboard
// "Finish setting up" card (one source of truth so the two can't drift).
// Coverage counts as done if the Settings template has demand OR the week
// currently loaded already carries requirements (an existing week being
// edited shouldn't read as "not set up").
export const getSchedulerReadiness = (state) => {
  const { settings, employees, schedule } = state;
  const teamRoles = getTeamRoles(settings, employees);
  const shiftTypes = getShiftTypes(settings);
  const openDays = getOpenDays(settings);

  const hasWeek = Boolean(settings.weekStartsOn);
  const hasHours = openDays.length > 0;

  const templateHasCoverage = teamRoles.some((role) =>
    DAYS.some((day) =>
      shiftTypes.some((shift) => Number(settings.roleCoverage?.[role]?.[day]?.[shift]) > 0)));
  const weekHasCoverage = Object.values(schedule.roleRequirements ?? {}).some((grid) =>
    Object.values(grid ?? {}).some((row) =>
      Object.values(row ?? {}).some((count) => Number(count) > 0)));
  const hasCoverage = templateHasCoverage || weekHasCoverage;

  const schedulableRoles = new Set(teamRoles);
  const hasTeam = getLocationEmployees(state).some((employee) =>
    employee.status !== "archived" && (employee.roles ?? []).some((role) => schedulableRoles.has(role)));

  const steps = [
    { key: "week", label: "Set your scheduling week", done: hasWeek, to: "/settings" },
    { key: "hours", label: "Set your business hours", done: hasHours, to: "/settings" },
    { key: "coverage", label: "Set coverage targets", done: hasCoverage, to: "/settings" },
    { key: "team", label: "Add your team", done: hasTeam, to: "/team" },
  ];

  return {
    hasWeek,
    hasHours,
    hasCoverage,
    hasTeam,
    ready: hasWeek && hasHours && hasCoverage && hasTeam,
    steps,
  };
};

// The saved status of one week: "published" when every signal record for it
// is published, "draft" when records exist but not all are, "none" when the
// week has no saved records at all.
export const getWeekStatus = (schedules = [], startDate) => {
  const records = schedules.filter((entry) => entry.startDate === startDate);
  const signalRecords = records.filter(recordHasSignal);

  if (records.length === 0) {
    return "none";
  }

  return signalRecords.length > 0 && signalRecords.every((entry) => entry.status === "published")
    ? "published"
    : "draft";
};

// The weeks offered by the "Jump to a week" sheet: last / this / next / the
// two after, plus any week that already has saved records — de-duplicated,
// each with its label and saved status, ordered by date.
export const getWeekChoices = (state, referenceDate = new Date()) => {
  const weekStartsOn = state.settings.weekStartsOn;
  const thisWeek = getCurrentWeekStartDate(weekStartsOn, referenceDate);

  if (!thisWeek) {
    return [];
  }

  const relatives = new Map([
    [addWeeks(thisWeek, -1), "Last week"],
    [thisWeek, "This week"],
    [addWeeks(thisWeek, 1), "Next week"],
    [addWeeks(thisWeek, 2), null],
    [addWeeks(thisWeek, 3), null],
  ]);

  const locationSchedules = getLocationSchedules(state);

  locationSchedules.forEach((entry) => {
    if (entry.startDate && !relatives.has(entry.startDate)) {
      relatives.set(entry.startDate, null);
    }
  });

  return Array.from(relatives.entries())
    .filter(([startDate]) => Boolean(startDate))
    .map(([startDate, relative]) => {
      const range = buildWeekRange(startDate, weekStartsOn);

      return {
        startDate,
        relative,
        label: range.weekLabel || startDate,
        status: getWeekStatus(locationSchedules, startDate),
        isCurrent: startDate === thisWeek,
      };
    })
    .sort((a, b) => (a.startDate < b.startDate ? -1 : 1));
};

// The most recent saved week strictly before `beforeStartDate`, or "" if
// there is none — the source for "Copy last week" (§7).
export const getPriorScheduledWeekStart = (schedules = [], beforeStartDate = "") => {
  const priorStarts = Array.from(
    new Set(schedules.map((record) => record.startDate).filter((date) => date && date < beforeStartDate))
  ).sort();

  return priorStarts[priorStarts.length - 1] ?? "";
};

// Call-outs that still need a replacement — no one is covering the slot yet
// (§6). The "needs coverage" flag on a shift is derived from this, never a
// stored boolean.
export const getUnresolvedCallOuts = (callOuts = []) =>
  callOuts.filter((callOut) => !callOut.coveredBy);

// Unresolved call-outs on one exact (week, role, day, shift).
export const getCalledOutFor = (callOuts = [], weekStartDate, role, day, shift) =>
  getUnresolvedCallOuts(callOuts).filter(
    (callOut) =>
      callOut.weekStartDate === weekStartDate
      && callOut.role === role
      && callOut.day === day
      && callOut.shift === shift
  );

// Copy-last-week conflicts that still matter: the flagged assignment is
// still on the canvas and the manager hasn't chosen "Keep anyway".
export const getLiveCopyConflicts = (schedule = {}) =>
  (schedule.copyConflicts ?? []).filter((conflict) => {
    if (conflict.resolved) {
      return false;
    }

    const shifts = schedule.assignments?.[conflict.role]?.[conflict.employeeId]?.[conflict.day] ?? [];

    return shifts.includes(conflict.shift);
  });

// Rolls the per-role schedule review (see calculateScheduleReview) up into
// week-level totals across every role that has coverage targets or
// assignments. `state.schedule` is whatever week the caller wants scored —
// the live canvas, or a getWeekView() snapshot of a past/future week.
export const computeWeekReviewTotals = (state) => {
  const totals = getWeekTotals(state, state.schedule.startDate);

  return {
    totalRequired: totals.needed,
    totalOpen: totals.spots,
    gapCount: totals.gaps,
    capAlertCount: getPeopleOverLimit(state).length,
  };
};

// Everyone over their weekly limit in the loaded week: their shifts across
// every role here plus the other locations. [{ employee, assigned, limit }]
export const getPeopleOverLimit = (state, schedule = state.schedule) => {
  const operatingHours = normalizeOperatingHours(state.settings?.operatingHours);
  const otherCounts = getOtherLocationShiftCounts(state, schedule.startDate);

  return (state.employees ?? [])
    .filter((employee) => employee.status !== "archived")
    .map((employee) => ({
      employee,
      assigned: countAssignedShiftsForEmployee(schedule.assignments ?? {}, employee.id, operatingHours)
        + (Number(otherCounts[employee.id]) || 0),
      limit: normalizeShiftsPerWeek(employee),
    }))
    .filter((entry) => entry.assigned > 0 && entry.assigned > entry.limit);
};

export const computeWeekCoverage = (state) => {
  const { totalRequired, totalOpen } = computeWeekReviewTotals(state);

  return { totalRequired, totalOpen };
};

// Three-state coverage status for one cell, plus "empty" for no demand.
// "none" (zero covered) is deliberately distinct from "partial" (short a
// person) — see §3 of the schedule-builder redesign spec.
export const coverageStatus = (filled, needed) => {
  if (needed <= 0) {
    return "empty";
  }

  if (filled >= needed) {
    return "full";
  }

  return filled <= 0 ? "none" : "partial";
};

const countAssignedForShift = (roleAssignments, roleEmployees, day, shift) =>
  roleEmployees.reduce(
    (count, employee) => count + ((roleAssignments[employee.id]?.[day] ?? []).includes(shift) ? 1 : 0),
    0,
  );

// Day x (role | shift) coverage matrix for the Week overview grid (§3).
// `role` null  -> one row per team role; each cell sums every shift type for
//                 that role on that day.
// `role` set   -> one row per shift type of that role; each cell is that one
//                 shift. Rows carry `role`/`shift` so a cell tap knows what
//                 the manager pointed at.
export const computeWeekGrid = ({
  schedule = {},
  employees = [],
  settings = {},
  teamRoles = [],
  role = null,
  callOuts = [],
  weekStartDate = schedule.startDate,
}) => {
  const shiftTypes = getShiftTypes(settings);
  const openDays = getOpenDays(settings);
  const activeEmployees = employees.filter((employee) => employee.status !== "archived");
  const unresolvedCallOuts = getUnresolvedCallOuts(callOuts);
  const rolesMode = !role;

  const cellFor = (rowRole, rowShifts, day) => {
    const roleAssignments = schedule.assignments?.[rowRole] ?? {};
    const requirements = schedule.roleRequirements?.[rowRole] ?? {};
    const roleEmployees = activeEmployees.filter((employee) => (employee.roles ?? []).includes(rowRole));
    const needed = rowShifts.reduce((total, shift) => total + (requirements?.[day]?.[shift] ?? 0), 0);
    const filled = rowShifts.reduce(
      (total, shift) => total + countAssignedForShift(roleAssignments, roleEmployees, day, shift),
      0,
    );
    const needsCoverage = unresolvedCallOuts.some(
      (callOut) =>
        callOut.weekStartDate === weekStartDate
        && callOut.role === rowRole
        && callOut.day === day
        && rowShifts.includes(callOut.shift)
    );

    return { day, filled, needed, status: coverageStatus(filled, needed), needsCoverage };
  };

  const rows = rolesMode
    ? teamRoles.map((teamRole) => ({
        key: teamRole,
        label: teamRole,
        role: teamRole,
        shift: null,
        cells: openDays.map((day) => cellFor(teamRole, shiftTypes, day)),
      }))
    : shiftTypes.map((shift) => ({
        key: shift,
        label: formatShiftLabel(settings, shift),
        role,
        shift,
        cells: openDays.map((day) => cellFor(role, [shift], day)),
      }));

  return { mode: rolesMode ? "roles" : "shifts", days: openDays, rows };
};

// The calendar date of each weekday for the week starting on `startDate`
// (an ISO yyyy-mm-dd on `weekStartsOn`). Used by the Day builder's day tabs.
export const getWeekDayDates = (startDate, weekStartsOn) => {
  const start = getDateFromISO(startDate);
  const startIndex = getDayIndex(weekStartsOn);

  if (!start || startIndex === -1) {
    return {};
  }

  return Object.fromEntries(
    DAYS.map((day) => {
      const offset = (getDayIndex(day) - startIndex + 7) % 7;
      const date = new Date(start);
      date.setDate(start.getDate() + offset);

      return [day, date];
    })
  );
};

// Everyone currently assigned to one exact (role, day, shift) slot.
export const getAssignedEmployees = ({ schedule = {}, employees = [], role, day, shift }) => {
  const bucket = schedule.assignments?.[role] ?? {};

  return employees.filter(
    (employee) =>
      employee.status !== "archived"
      && (employee.roles ?? []).includes(role)
      && (bucket[employee.id]?.[day] ?? []).includes(shift)
  );
};

// Everyone who could be added to a (role, day, shift) slot. `blockedReason`
// is set for the picks the TOGGLE_ASSIGNMENT reducer refuses: a shift they
// can't work ("unavailable"), or the same shift that day under another role
// ("double-booked"). Going over the weekly limit is allowed but flagged:
// `overLimit` with `limitWarning` ("Maria would be on 6 of 5 shifts this
// week"). `isSecondShift` marks someone already on a different shift that
// day. `assignedThisWeek` counts every role here plus the other locations
// (`otherLocationCounts`, from other_location_shift_counts). Already-assigned
// people are left out. Order: can be picked, then within their limit, then
// the lightest week.
export const getEligibleCandidates = ({ schedule = {}, employees = [], settings = {}, role, day, shift, otherLocationCounts = {} }) => {
  const operatingHours = normalizeOperatingHours(settings.operatingHours);
  const allAssignments = schedule.assignments ?? {};
  const bucket = allAssignments[role] ?? {};

  // Nobody is offered for a shift taken out of setup.
  if (getAllShiftDefs(settings).some((def) => def.id === shift && def.removed)) {
    return [];
  }

  return employees
    .filter(
      (employee) =>
        employee.status !== "archived"
        && (employee.roles ?? []).includes(role)
        && !(bucket[employee.id]?.[day] ?? []).includes(shift)
    )
    .map((employee) => {
      const cap = normalizeShiftsPerWeek(employee);
      const atOtherLocations = Math.max(0, Number(otherLocationCounts[employee.id]) || 0);
      const assignedThisWeek = countAssignedShiftsForEmployee(allAssignments, employee.id, operatingHours) + atOtherLocations;
      const isAvailable = (employee.availability?.[day] ?? []).includes(shift);
      const isDoubleBooked = Object.entries(allAssignments).some(
        ([otherRole, otherBucket]) =>
          otherRole !== role && (otherBucket[employee.id]?.[day] ?? []).includes(shift)
      );
      // Already on a different shift that day (any role). Allowed, but it is
      // a second shift, which the manager confirms when publishing.
      const isSecondShift = Object.values(allAssignments).some(
        (otherBucket) => (otherBucket[employee.id]?.[day] ?? []).some((otherShift) => otherShift !== shift)
      );
      const blockedReason = !isAvailable
        ? "unavailable"
        : isDoubleBooked
          ? "double-booked"
          : null;
      const overLimit = assignedThisWeek + 1 > cap;

      return {
        employee,
        cap,
        assignedThisWeek,
        atOtherLocations,
        blockedReason,
        eligible: !blockedReason,
        isSecondShift,
        overLimit,
        limitWarning: overLimit ? describeLimitWarning(employee.name, assignedThisWeek + 1, cap) : null,
      };
    })
    .sort(
      (a, b) => Number(b.eligible) - Number(a.eligible)
        || Number(a.overLimit) - Number(b.overLimit)
        || a.assignedThisWeek - b.assignedThisWeek
    );
};

// Everyone working more than one shift on the same day this week, across
// all roles: [{ employeeId, day, shifts: [{ role, shift }] }]. A second
// shift is allowed, but only with the manager's confirmation at Publish.
export const getSecondShifts = (assignments = {}) => {
  const byEmployeeDay = new Map();

  Object.entries(assignments).forEach(([role, bucket]) => {
    Object.entries(bucket ?? {}).forEach(([employeeId, byDay]) => {
      DAYS.forEach((day) => {
        (byDay?.[day] ?? []).forEach((shift) => {
          const key = `${employeeId}__${day}`;
          const entry = byEmployeeDay.get(key) ?? { employeeId, day, shifts: [] };

          entry.shifts.push({ role, shift });
          byEmployeeDay.set(key, entry);
        });
      });
    });
  });

  return [...byEmployeeDay.values()].filter((entry) => entry.shifts.length > 1);
};

// Per-(role, shift) cards for one day of the Day builder, respecting the
// active role filter (`role` null = every team role). A card is included
// when the slot has demand or someone is on it (an over-staffed slot whose
// target dropped to zero still needs to be visible so people can be moved).
export const computeDayCards = ({
  schedule = {},
  employees = [],
  settings = {},
  teamRoles = [],
  role = null,
  day,
  callOuts = [],
  weekStartDate = schedule.startDate,
}) => {
  const shiftTypes = getShiftTypes(settings);
  const roles = role ? [role] : teamRoles;
  const employeesById = Object.fromEntries(employees.map((employee) => [employee.id, employee]));

  return roles.flatMap((cardRole) => {
    const requirements = schedule.roleRequirements?.[cardRole] ?? {};

    return shiftTypes
      .map((shift) => {
        const needed = requirements?.[day]?.[shift] ?? 0;
        const assigned = getAssignedEmployees({ schedule, employees, role: cardRole, day, shift });
        const calledOut = getCalledOutFor(callOuts, weekStartDate, cardRole, day, shift).map((callOut) => ({
          ...callOut,
          employeeName: employeesById[callOut.employeeId]?.name ?? "Someone",
        }));

        return {
          key: `${cardRole}__${shift}`,
          role: cardRole,
          shift,
          label: formatShiftLabel(settings, shift, day),
          needed,
          assigned,
          calledOut,
          status: coverageStatus(assigned.length, needed),
        };
      })
      .filter((card) => card.needed > 0 || card.assigned.length > 0 || card.calledOut.length > 0);
  });
};

// Collapses every saved/published record for a week into the single set of
// week-level fields the live canvas needs (status, notes, timestamps).
const summarizeWeekRecords = (recordsForWeek = []) => {
  const timeOf = (entry) => Math.max(
    entry.savedAt ? new Date(entry.savedAt).getTime() : 0,
    entry.publishedAt ? new Date(entry.publishedAt).getTime() : 0,
  );
  const mostRecent = recordsForWeek.reduce(
    (latest, entry) => (!latest || timeOf(entry) > timeOf(latest) ? entry : latest),
    null,
  );
  const lastSavedAt = recordsForWeek.reduce((max, entry) => (
    entry.savedAt && (!max || new Date(entry.savedAt) > new Date(max)) ? entry.savedAt : max
  ), null);
  const lastPublishedAt = recordsForWeek.reduce((max, entry) => (
    entry.publishedAt && (!max || new Date(entry.publishedAt) > new Date(max)) ? entry.publishedAt : max
  ), null);
  const signalRecords = recordsForWeek.filter(recordHasSignal);
  const status = signalRecords.length > 0 && signalRecords.every((entry) => entry.status === "published")
    ? "published"
    : "draft";

  return {
    status,
    notes: mostRecent?.notes ?? "",
    lastSavedAt,
    lastPublishedAt,
  };
};

// Weekly requirements are seeded per role from that role's saved record for
// the week if one exists (its snapshot, for History accuracy), otherwise
// from the current Settings coverage template. Requirements are no longer
// typed per week — see §1 of the schedule-builder redesign spec.
const seedRoleRequirements = (recordsByRole, settings, teamRoles, shiftTypes, operatingHours) =>
  normalizeRoleRequirements(
    Object.fromEntries(teamRoles.map((role) => [
      role,
      recordsByRole[role]?.requirements ?? settings.roleCoverage?.[role] ?? {},
    ])),
    teamRoles,
    shiftTypes,
    operatingHours
  );

// One-time backfill for orgs created before settings.roleCoverage existed:
// take the most recently touched saved record per role and lift its
// requirements grid into the template.
const deriveCoverageFromSchedules = (schedules = []) => {
  const timeOf = (entry) => Math.max(
    entry?.savedAt ? new Date(entry.savedAt).getTime() : 0,
    entry?.publishedAt ? new Date(entry.publishedAt).getTime() : 0,
    entry?.createdAt ? new Date(entry.createdAt).getTime() : 0,
  );

  const latestByRole = {};

  schedules.forEach((entry) => {
    if (!entry?.role) {
      return;
    }

    if (!latestByRole[entry.role] || timeOf(entry) >= timeOf(latestByRole[entry.role])) {
      latestByRole[entry.role] = entry;
    }
  });

  return Object.fromEntries(
    Object.entries(latestByRole).map(([role, entry]) => [role, entry.requirements ?? {}])
  );
};

const hydrateScheduleForWeek = (state, startDate) => {
  const shiftTypes = getShiftTypes(state.settings);
  const operatingHours = normalizeOperatingHours(state.settings.operatingHours);
  const teamRoles = getTeamRoles(state.settings, getLocationEmployees(state));
  const recordsForWeek = startDate
    ? getLocationSchedules(state).filter((entry) => entry.startDate === startDate)
    : [];
  const recordsByRole = Object.fromEntries(recordsForWeek.map((entry) => [entry.role, entry]));
  const roleRequirements = seedRoleRequirements(recordsByRole, state.settings, teamRoles, shiftTypes, operatingHours);
  // Each role's bucket now maps 1:1 to its own saved record for this week —
  // no merge needed, unlike the old flat/shared assignments shape.
  const assignments = Object.fromEntries(teamRoles.map((role) => [
    role,
    normalizeRoleAssignments(recordsByRole[role]?.assignments ?? {}, state.employees, shiftTypes, operatingHours),
  ]));
  const summary = summarizeWeekRecords(recordsForWeek);

  return {
    hasUnsavedChanges: false,
    status: summary.status,
    notes: summary.notes,
    lastSavedAt: summary.lastSavedAt,
    lastPublishedAt: summary.lastPublishedAt,
    roleRequirements,
    assignments,
    // Copy-last-week review state is per-canvas and transient — switching
    // weeks always clears it.
    copiedFrom: null,
    copyConflicts: [],
  };
};

// Read-only view of a given week's requirements/assignments/status, built
// straight from saved history (schedules[]) rather than the live editing
// canvas — lets other views (e.g. Dashboard) show "this week" without
// depending on, or disturbing, whatever week is currently being edited.
export const getWeekView = (state, startDate) => {
  const weekRange = buildWeekRange(startDate, state.settings.weekStartsOn);

  return {
    ...weekRange,
    ...hydrateScheduleForWeek(state, weekRange.startDate),
  };
};

// ---------------------------------------------------------------------------
// One set of numbers: shifts needed, filled and spots left for one week at
// the current location. Home, the builder, publish and History all read
// this, so the same week shows the same totals everywhere.
//
// Which version of the week is counted:
// - the week on the builder's canvas with unsaved edits: the canvas, so an
//   edit shows straight away (autosave writes it a couple of seconds later);
// - a past week (it ended before today) that was saved: what was saved at the
//   time, so closing a day or removing a shift later doesn't rewrite it;
// - anything else (this week, future weeks, an unsaved past week): today's
//   setup, through the canvas when it's this week, otherwise getWeekView.
//
// "Filled" never counts above the number needed: an extra person on a
// shift doesn't fill a spot somewhere else. `assigned` is every shift given
// out on the counted days, extras included.
// ---------------------------------------------------------------------------

const emptyWeekTotals = (source = "setup") => ({
  needed: 0, filled: 0, spots: 0, assigned: 0, gaps: 0, byDay: [], byRole: {}, source,
});

const addToTotals = (totals, role, day, needed, onShift) => {
  const filled = Math.min(needed, onShift);
  const spots = needed - filled;
  const dayEntry = totals.dayMap.get(day);
  const roleEntry = totals.byRole[role] ?? (totals.byRole[role] = { needed: 0, filled: 0, spots: 0, firstSpotDay: null });

  totals.needed += needed;
  totals.filled += filled;
  totals.spots += spots;
  totals.assigned += onShift;
  totals.gaps += spots > 0 ? 1 : 0;
  dayEntry.needed += needed;
  dayEntry.filled += filled;
  dayEntry.spots += spots;
  dayEntry.assigned += onShift;
  roleEntry.needed += needed;
  roleEntry.filled += filled;
  roleEntry.spots += spots;
  if (spots > 0 && !roleEntry.firstSpotDay) {
    roleEntry.firstSpotDay = day;
  }
};

const finishTotals = (totals, keepDay) => {
  const { dayMap, ...rest } = totals;

  return {
    ...rest,
    byDay: [...dayMap.values()].filter(keepDay),
  };
};

const startTotals = (days, source) => ({
  ...emptyWeekTotals(source),
  dayMap: new Map(days.map((day) => [day, { day, needed: 0, filled: 0, spots: 0, assigned: 0 }])),
});

// What was saved at the time: each role's record, its own shift ids and days.
const countSavedWeek = (records, weekStartsOn, openDays) => {
  const days = getWeekDays(weekStartsOn);
  const totals = startTotals(days, "saved");

  records.forEach((record) => {
    const requirements = record.requirements ?? {};
    const assignments = record.assignments ?? {};

    days.forEach((day) => {
      const shiftIds = new Set(Object.keys(requirements[day] ?? {}));
      Object.values(assignments).forEach((byDay) => (byDay?.[day] ?? []).forEach((shift) => shiftIds.add(shift)));

      shiftIds.forEach((shift) => {
        const needed = Math.max(0, Number(requirements[day]?.[shift]) || 0);
        const onShift = Object.values(assignments).filter((byDay) => (byDay?.[day] ?? []).includes(shift)).length;

        addToTotals(totals, record.role, day, needed, onShift);
      });
    });
  });

  return finishTotals(totals, (entry) => entry.needed > 0 || entry.assigned > 0 || openDays.includes(entry.day));
};

// Today's setup: this location's open days, shifts and roles.
const countWeekFromSetup = (state, schedule) => {
  const settings = state.settings ?? {};
  const days = getOpenDays(settings);
  const shiftTypes = getShiftTypes(settings);
  const roles = [...new Set([
    ...getTeamRoles(settings, state.employees ?? []),
    ...Object.keys(schedule.roleRequirements ?? {}),
  ])];
  const activeEmployees = (state.employees ?? []).filter((employee) => employee.status !== "archived");
  const totals = startTotals(days, "setup");

  roles.forEach((role) => {
    const bucket = schedule.assignments?.[role] ?? {};
    const roleEmployees = activeEmployees.filter((employee) => (employee.roles ?? []).includes(role));

    days.forEach((day) => {
      shiftTypes.forEach((shift) => {
        const needed = Math.max(0, Number(schedule.roleRequirements?.[role]?.[day]?.[shift]) || 0);
        const onShift = roleEmployees.filter((employee) => (bucket[employee.id]?.[day] ?? []).includes(shift)).length;

        if (needed > 0 || onShift > 0) {
          addToTotals(totals, role, day, needed, onShift);
        }
      });
    });
  });

  return finishTotals(totals, () => true);
};

export const getWeekTotals = (state, startDate = state?.schedule?.startDate, { today = formatISODate(new Date()) } = {}) => {
  if (!state || !startDate) {
    return emptyWeekTotals();
  }

  const settings = state.settings ?? {};
  const records = getLocationSchedules(state).filter((entry) => entry.startDate === startDate);
  const endDate = records.find((entry) => entry.endDate)?.endDate
    || buildWeekRange(startDate, settings.weekStartsOn).endDate;
  const onCanvas = state.schedule?.startDate === startDate;
  const isPast = Boolean(endDate) && endDate < today;

  if (isPast && records.length > 0 && !(onCanvas && state.schedule.hasUnsavedChanges)) {
    return countSavedWeek(records, settings.weekStartsOn, getOpenDays(settings));
  }

  return countWeekFromSetup(state, onCanvas ? state.schedule : hydrateScheduleForWeek(state, startDate));
};

const applyWeekContext = (state, startDate) => ({
  ...state,
  schedule: {
    ...state.schedule,
    ...getWeekView(state, startDate),
  },
});

const hasScheduleDraftProgress = (schedule = {}) => {
  const hasRequirements = Object.values(schedule.roleRequirements ?? {}).some((grid) =>
    Object.values(grid ?? {}).some((dayRequirements) =>
      Object.values(dayRequirements ?? {}).some((requiredCount) => Number(requiredCount) > 0)
    )
  );
  const hasAssignments = Object.values(schedule.assignments ?? {}).some((roleBucket) =>
    Object.values(roleBucket ?? {}).some((employeeDays) =>
      Object.values(employeeDays ?? {}).some((assignedShifts) => (assignedShifts ?? []).length > 0)
    )
  );

  return Boolean(
    schedule.weekLabel
    || schedule.startDate
    || schedule.endDate
    || schedule.notes
    || hasRequirements
    || hasAssignments
  );
};

const createDefaultSchedule = (
  employees = [],
  shiftTypes = DEFAULT_SHIFT_IDS,
  teamRoles = Object.values(BASE_TEAM_ROLES),
  operatingHours = normalizeOperatingHours()
) => {
  const emptyRequirements = normalizeRequirements(createEmptyRequirements(shiftTypes), shiftTypes, operatingHours);

  return {
    weekLabel: "",
    startDate: "",
    endDate: "",
    status: "draft",
    roleRequirements: Object.fromEntries(teamRoles.map((role) => [role, emptyRequirements])),
    assignments: createEmptyAssignments(employees, teamRoles, operatingHours),
    notes: "",
    lastSavedAt: null,
    lastPublishedAt: null,
    hasUnsavedChanges: false,
    copiedFrom: null,
    copyConflicts: [],
  };
};

const createDefaultState = () => {
  const settings = {
    businessName: "ShiftSizzle",
    locationName: "",
    publishNotifications: true,
    shiftDefs: normalizeShiftDefs(DEFAULT_SHIFT_DEFS),
    teamRoles: [...DEFAULT_TEAM_ROLES],
    roleCoverage: normalizeRoleCoverage({}, DEFAULT_TEAM_ROLES, DEFAULT_SHIFT_IDS),
    weekStartsOn: "",
    operatingHours: normalizeOperatingHours(),
  };

  return {
    settings,
    // Multi-location support: `settings` above is a merged view (account
    // fields + the current location's fields); `locations` and
    // `currentLocationId` are the actual source of truth for the
    // location-scoped slice of it. Empty/null pre-hydration — HYDRATE_FROM_SERVER
    // always resolves at least one location (real or a backward-compat
    // synthesized one) before the app is used.
    locations: [],
    currentLocationId: null,
    employees: [],
    schedule: createDefaultSchedule([], DEFAULT_SHIFT_IDS, getTeamRoles(settings, []), normalizeOperatingHours()),
    schedules: [],
    // Call-out events (§6), org-wide and not week-scoped in state — each
    // row carries its own weekStartDate.
    callOuts: [],
    // Shifts each person has at the organisation's other locations in one
    // week (other_location_shift_counts, migration 0014):
    // { locationId, startDate, counts: { [employeeId]: n } } or null.
    otherLocationShifts: null,
    // False until the first HYDRATE_FROM_SERVER — lets consumers (and
    // tests) tell "org data hasn't loaded yet" apart from "this org
    // genuinely has zero employees/schedules".
    isHydrated: false,
  };
};

const normalizeSettings = (settings = {}, schedule = {}) => {
  const {
    additionalTeamRoles: _legacyAdditionalTeamRoles,
    shiftTypes: _legacyShiftTypes,
    shiftTimes: _legacyShiftTimes,
    ...normalizedSettings
  } = {
    ...createDefaultState().settings,
    ...settings,
  };

  const explicitTeamRoles = getUniqueValues(settings.teamRoles ?? []);
  const shiftDefs = normalizeShiftDefs(normalizedSettings.shiftDefs);
  const resolvedShiftTypes = shiftDefs.filter((def) => !def.removed).map((def) => def.id);
  const resolvedTeamRoles = explicitTeamRoles.length
    ? explicitTeamRoles
    : legacyTeamRoles(settings.additionalTeamRoles ?? []);

  return {
    ...normalizedSettings,
    shiftDefs,
    teamRoles: resolvedTeamRoles,
    roleCoverage: normalizeRoleCoverage(normalizedSettings.roleCoverage, resolvedTeamRoles, resolvedShiftTypes),
    weekStartsOn: inferWeekStartsOn(normalizedSettings, schedule),
    operatingHours: normalizeOperatingHours(normalizedSettings.operatingHours),
    usualShiftsPerWeek: normalizeUsualShiftsPerWeek(normalizedSettings.usualShiftsPerWeek),
  };
};

// A pre-multi-role save has `schedule.assignments` keyed directly by
// employee id (flat), not by role — none of those keys will match a team
// role name. Detecting that shape lets us tell old data apart from the new
// role-partitioned shape without a version flag.
const isLegacyFlatAssignments = (assignments = {}, teamRoles = []) => {
  const keys = Object.keys(assignments);

  return keys.length > 0 && keys.every((key) => !teamRoles.includes(key));
};

const normalizeSchedule = (schedule = {}, employees = [], settings = {}) => {
  const shiftTypes = getShiftTypes(settings);
  const teamRoles = getTeamRoles(settings, employees);
  const operatingHours = normalizeOperatingHours(settings.operatingHours);
  const roleRequirements = normalizeRoleRequirements(schedule.roleRequirements, teamRoles, shiftTypes, operatingHours);
  // Legacy flat (pre-multi-role) live-canvas assignments can't be mapped to
  // a role unambiguously here without also knowing each employee's old
  // single role; the durable schedules[] history (unaffected by this) is
  // what matters most, so an old flat live canvas just resets to empty
  // rather than carrying stale, misattributed data forward.
  const rawAssignments = isLegacyFlatAssignments(schedule.assignments, teamRoles) ? {} : schedule.assignments;
  const assignments = normalizeAssignments(rawAssignments, employees, teamRoles, shiftTypes, operatingHours);
  const lastSavedAt = typeof schedule.lastSavedAt === "string" && schedule.lastSavedAt
    ? schedule.lastSavedAt
    : schedule.status === "published" || Boolean(schedule.lastPublishedAt)
      ? schedule.lastPublishedAt
      : null;
  const {
    publishHistory: _legacyPublishHistory,
    selectedRole: _legacySelectedRole,
    requirements: _legacyRequirements,
    ...restSchedule
  } = schedule;

  return {
    ...createDefaultSchedule(employees, shiftTypes, teamRoles, operatingHours),
    ...restSchedule,
    lastSavedAt,
    hasUnsavedChanges: typeof schedule.hasUnsavedChanges === "boolean"
      ? schedule.hasUnsavedChanges
      : Boolean(hasScheduleDraftProgress(schedule) && !lastSavedAt),
    roleRequirements,
    assignments,
  };
};

const AppStateContext = createContext(null);

// Exported for tests of the scheduling rules (scheduleRules.test.js).
export const appStateReducer = (state, action) => {
  switch (action.type) {
    case "UPSERT_EMPLOYEE": {
      const shiftTypes = getShiftTypes(state.settings);
      const existingEmployee = state.employees.find((currentEmployee) => currentEmployee.id === action.payload.id);
      const employee = {
        ...action.payload,
        availability: normalizeAvailability(action.payload.availability ?? createAvailability(shiftTypes), getAvailabilityShiftIds(state.settings)),
        status: action.payload.status ?? "active",
        // New hires default to the location currently in view; editing an
        // existing employee keeps their home location unless the payload
        // (e.g. a future reassign-location action) explicitly changes it.
        locationId: action.payload.locationId ?? existingEmployee?.locationId ?? state.currentLocationId,
        sharedLocationIds: action.payload.sharedLocationIds ?? existingEmployee?.sharedLocationIds ?? [],
      };
      const employees = existingEmployee
        ? state.employees.map((currentEmployee) =>
            currentEmployee.id === employee.id ? employee : currentEmployee
          )
        : [...state.employees, employee];

      return {
        ...state,
        employees,
      };
    }
    case "ARCHIVE_EMPLOYEE": {
      return {
        ...state,
        employees: state.employees.map((employee) =>
          employee.id === action.payload ? { ...employee, status: "archived" } : employee
        ),
      };
    }
    case "REACTIVATE_EMPLOYEE": {
      return {
        ...state,
        employees: state.employees.map((employee) =>
          employee.id === action.payload ? { ...employee, status: "active" } : employee
        ),
      };
    }
    case "IMPORT_EMPLOYEES": {
      const shiftTypes = getShiftTypes(state.settings);
      const employees = action.payload.reduce((nextEmployees, employee) => {
        const normalizedEmployee = normalizeEmployee({
          ...employee,
          id: employee.id ?? crypto.randomUUID(),
          availability: employee.availability ?? createAvailability(shiftTypes),
          status: employee.status ?? "active",
          locationId: employee.locationId ?? state.currentLocationId,
          sharedLocationIds: employee.sharedLocationIds ?? [],
        }, getAvailabilityShiftIds(state.settings));
        const existingEmployeeIndex = nextEmployees.findIndex((currentEmployee) => currentEmployee.id === normalizedEmployee.id);

        if (existingEmployeeIndex === -1) {
          return [...nextEmployees, normalizedEmployee];
        }

        return nextEmployees.map((currentEmployee, index) => (
          index === existingEmployeeIndex ? normalizedEmployee : currentEmployee
        ));
      }, state.employees);

      return {
        ...state,
        employees,
      };
    }
    case "UPDATE_SETTINGS": {
      const settings = normalizeSettings({
        ...state.settings,
        ...action.payload,
      });
      const shiftTypes = getShiftTypes(settings);
      const operatingHours = normalizeOperatingHours(settings.operatingHours);
      const employees = state.employees.map((employee) => normalizeEmployee(employee, getAvailabilityShiftIds(settings)));
      const teamRoles = getTeamRoles(settings, employees);
      const weekRange = buildWeekRange(state.schedule.startDate, settings.weekStartsOn);
      // A changed coverage template re-seeds this week's requirements for any
      // role that hasn't already snapshotted a record for the week.
      const coverageChanged = "roleCoverage" in action.payload
        || ["shiftDefs", "teamRoles", "operatingHours"].some((key) => key in action.payload);
      const recordsByRole = coverageChanged
        ? Object.fromEntries(
            state.schedules
              .filter((entry) => entry.startDate === state.schedule.startDate)
              .map((entry) => [entry.role, entry])
          )
        : {};
      const roleRequirements = coverageChanged
        ? seedRoleRequirements(recordsByRole, settings, teamRoles, shiftTypes, operatingHours)
        : normalizeRoleRequirements(state.schedule.roleRequirements, teamRoles, shiftTypes, operatingHours);
      const assignments = normalizeAssignments(state.schedule.assignments, employees, teamRoles, shiftTypes, operatingHours);
      const invalidatesDraft = ["shiftDefs", "teamRoles", "operatingHours", "weekStartsOn", "roleCoverage"]
        .some((key) => key in action.payload);
      const draftResetFields = invalidatesDraft
        ? { hasUnsavedChanges: true, status: "draft" }
        : {};

      // `settings` above is the merged view; persist its location-scoped
      // slice onto the current location record too, so it isn't lost the
      // next time a different location is selected (or on next hydration,
      // once this reaches the server). No-op today with a single location,
      // since the merge and the location record describe the same thing.
      const currentLocation = state.locations.find((location) => location.id === state.currentLocationId)
        ?? state.locations[0]
        ?? null;
      const locations = currentLocation
        ? state.locations.map((location) =>
            location.id === currentLocation.id ? applySettingsToLocation(location, settings) : location
          )
        : state.locations;

      return {
        ...state,
        settings,
        locations,
        employees,
        schedule: {
          ...state.schedule,
          ...weekRange,
          roleRequirements,
          assignments,
          ...draftResetFields,
        },
      };
    }
    case "SELECT_WEEK": {
      return applyWeekContext(state, action.payload.startDate);
    }
    // Switches which location is in view — the multi-location analog of
    // SELECT_WEEK. Recomputes the `settings` merge for the new location and
    // re-derives the live schedule canvas the same way SELECT_WEEK does
    // (applyWeekContext already location-scopes via getLocationSchedules).
    case "SET_CURRENT_LOCATION": {
      const nextLocation = state.locations.find((location) => location.id === action.payload.locationId);

      if (!nextLocation) {
        return state;
      }

      const settings = normalizeSettings(applyLocationToSettings(state.settings, nextLocation));
      const nextState = { ...state, currentLocationId: nextLocation.id, settings };
      const startDate = getCurrentWeekStartDate(settings.weekStartsOn) || state.schedule.startDate;

      return applyWeekContext(nextState, startDate);
    }
    case "ADD_LOCATION": {
      const nextLocation = normalizeLocation({ ...action.payload, id: action.payload?.id || crypto.randomUUID() });

      return { ...state, locations: [...state.locations, nextLocation] };
    }
    // Generic location settings edit from outside the main Settings form
    // (e.g. a future "Locations" admin screen) — UPDATE_SETTINGS remains the
    // path for editing the *current* location's settings today.
    case "UPDATE_LOCATION": {
      const locations = state.locations.map((location) =>
        location.id === action.payload.id ? normalizeLocation({ ...location, ...action.payload }) : location
      );

      if (action.payload.id !== state.currentLocationId) {
        return { ...state, locations };
      }

      const updatedCurrentLocation = locations.find((location) => location.id === action.payload.id);

      return {
        ...state,
        locations,
        settings: normalizeSettings(applyLocationToSettings(state.settings, updatedCurrentLocation)),
      };
    }
    case "ARCHIVE_LOCATION": {
      return {
        ...state,
        locations: state.locations.map((location) =>
          location.id === action.payload ? { ...location, isArchived: true } : location
        ),
      };
    }
    // Grants/revokes are additive to the employee's own record
    // (sharedLocationIds) rather than a separate list — see
    // multi-location-data-model-spec.md §0 ("a grant, not a second home").
    case "GRANT_EMPLOYEE_LOCATION_ACCESS": {
      const { employeeId, locationId } = action.payload;

      return {
        ...state,
        employees: state.employees.map((employee) =>
          employee.id === employeeId
            ? { ...employee, sharedLocationIds: getUniqueValues([...(employee.sharedLocationIds ?? []), locationId]) }
            : employee
        ),
      };
    }
    case "REVOKE_EMPLOYEE_LOCATION_ACCESS": {
      const { employeeId, locationId } = action.payload;

      return {
        ...state,
        employees: state.employees.map((employee) =>
          employee.id === employeeId
            ? { ...employee, sharedLocationIds: (employee.sharedLocationIds ?? []).filter((id) => id !== locationId) }
            : employee
        ),
      };
    }
    // A grant to the location that's now home is redundant — drop it so
    // "shared with" listings don't show the employee's own home location
    // (mirrors reassign_employee_home_location's server-side RPC).
    case "REASSIGN_EMPLOYEE_HOME_LOCATION": {
      const { employeeId, locationId } = action.payload;

      return {
        ...state,
        employees: state.employees.map((employee) =>
          employee.id === employeeId
            ? {
                ...employee,
                locationId,
                sharedLocationIds: (employee.sharedLocationIds ?? []).filter((id) => id !== locationId),
              }
            : employee
        ),
      };
    }
    case "UPDATE_REQUIREMENTS": {
      const { role, day, shift, value } = action.payload;

      if (!role) {
        return state;
      }

      const shiftTypes = getShiftTypes(state.settings);
      const operatingHours = normalizeOperatingHours(state.settings.operatingHours);
      const currentGrid = state.schedule.roleRequirements[role] ?? createEmptyRequirements(shiftTypes);
      const nextGrid = normalizeRequirements(
        { ...currentGrid, [day]: { ...currentGrid[day], [shift]: value } },
        shiftTypes,
        operatingHours
      );

      return {
        ...state,
        schedule: {
          ...state.schedule,
          roleRequirements: { ...state.schedule.roleRequirements, [role]: nextGrid },
          hasUnsavedChanges: true,
          status: "draft",
        },
      };
    }
    case "APPLY_REQUIREMENTS_TO_ALL_DAYS": {
      const { role, sourceDay } = action.payload;

      if (!role) {
        return state;
      }

      const shiftTypes = getShiftTypes(state.settings);
      const operatingHours = normalizeOperatingHours(state.settings.operatingHours);
      const currentGrid = state.schedule.roleRequirements[role] ?? createEmptyRequirements(shiftTypes);
      const sourceRow = currentGrid[sourceDay] ?? {};
      const nextGrid = normalizeRequirements(
        Object.fromEntries(DAYS.map((day) => [day, { ...sourceRow }])),
        shiftTypes,
        operatingHours
      );

      return {
        ...state,
        schedule: {
          ...state.schedule,
          roleRequirements: { ...state.schedule.roleRequirements, [role]: nextGrid },
          hasUnsavedChanges: true,
          status: "draft",
        },
      };
    }
    case "TOGGLE_ASSIGNMENT": {
      const { employeeId, role, day, shift } = action.payload;
      const employee = state.employees.find((currentEmployee) => currentEmployee.id === employeeId);

      if (!employee || !role || !employee.roles.includes(role)) {
        return state;
      }

      const allAssignments = state.schedule.assignments;
      const roleBucket = allAssignments[role] ?? {};
      const currentDayAssignments = roleBucket[employeeId]?.[day] ?? [];
      const hasAssignment = currentDayAssignments.includes(shift);

      if (!hasAssignment) {
        // A hand pick may go over the person's weekly limit (the builder
        // warns, "Maria would be on 6 of 5 shifts this week"), and may be a
        // different shift on a day they already work (a second shift). It
        // can't be a shift they can't work, or the same shift twice that day
        // under another role.
        const isAvailable = (employee.availability?.[day] ?? []).includes(shift);
        const isDoubleBookedElsewhere = Object.entries(allAssignments).some(
          ([otherRole, bucket]) => otherRole !== role && (bucket[employeeId]?.[day] ?? []).includes(shift)
        );
        // Nor a shift taken out of setup (taking someone off one is fine).
        const isRemovedShift = !getShiftTypes(state.settings).includes(shift);

        if (!isAvailable || isDoubleBookedElsewhere || isRemovedShift) {
          return state;
        }
      }

      const nextDayAssignments = hasAssignment
        ? currentDayAssignments.filter((currentShift) => currentShift !== shift)
        : [...currentDayAssignments, shift];

      return {
        ...state,
        schedule: {
          ...state.schedule,
          hasUnsavedChanges: true,
          status: "draft",
          assignments: {
            ...allAssignments,
            [role]: {
              ...roleBucket,
              [employeeId]: {
                ...(roleBucket[employeeId] ?? {}),
                [day]: nextDayAssignments,
              },
            },
          },
        },
      };
    }
    case "AUTO_BUILD_SCHEDULE": {
      const { role } = action.payload;
      const shiftTypes = getShiftTypes(state.settings);
      const operatingHours = normalizeOperatingHours(state.settings.operatingHours);
      const requirements = state.schedule.roleRequirements[role] ?? {};
      const hasCoverageTargets = Object.values(requirements).some((dayRequirements) =>
        Object.values(dayRequirements ?? {}).some((requiredCount) => Number(requiredCount) > 0)
      );

      if (!role || !state.schedule.startDate || !state.schedule.endDate || !hasCoverageTargets) {
        return state;
      }

      return {
        ...state,
        schedule: {
          ...state.schedule,
          hasUnsavedChanges: true,
          status: "draft",
          assignments: setAssignmentsForRole(
            state.schedule.assignments,
            role,
            state.employees,
            buildAssignments(state.employees, role, requirements, state.schedule.assignments, shiftTypes, operatingHours, {
              weekDays: getWeekDays(state.settings.weekStartsOn),
              otherCounts: getOtherLocationShiftCounts(state),
            }),
            shiftTypes,
            operatingHours
          ),
        },
      };
    }
    // Replaces one role's assignments with an externally-produced list of
    // picks (the AI schedule draft), keeping every rule the reducer enforces
    // — availability, the cross-role weekly cap, at most one shift a day per
    // person (a second needs a manager's hand pick), no duplicates. Picks
    // that would break a rule are dropped, so a bad draft can only
    // under-fill, never mis-schedule.
    case "APPLY_ROLE_ASSIGNMENTS": {
      const { role, picks = [] } = action.payload ?? {};

      if (!role) {
        return state;
      }

      const shiftTypes = getShiftTypes(state.settings);
      const operatingHours = normalizeOperatingHours(state.settings.operatingHours);
      const openDays = DAYS.filter((day) => operatingHours[day]?.isOpen);
      const employeesById = Object.fromEntries(state.employees.map((employee) => [employee.id, employee]));
      const otherRoles = Object.fromEntries(
        Object.entries(state.schedule.assignments ?? {}).filter(([otherRole]) => otherRole !== role)
      );

      const nextRoleBucket = Object.fromEntries(state.employees.map((employee) => [employee.id, {}]));

      picks.forEach(({ employeeId, day, shift }) => {
        const employee = employeesById[employeeId];

        if (
          !employee
          || employee.status === "archived"
          || !(employee.roles ?? []).includes(role)
          || !openDays.includes(day)
          || !shiftTypes.includes(shift)
        ) {
          return;
        }

        const currentDay = nextRoleBucket[employeeId][day] ?? [];

        if (currentDay.length > 0) {
          return;
        }

        if (!(employee.availability?.[day] ?? []).includes(shift)) {
          return;
        }

        const worksThatDayElsewhere = Object.values(otherRoles).some(
          (bucket) => (bucket[employeeId]?.[day] ?? []).length > 0
        );

        if (worksThatDayElsewhere) {
          return;
        }

        const assignedThisRole = openDays.reduce(
          (total, openDay) => total + (nextRoleBucket[employeeId][openDay] ?? []).length,
          0,
        );
        const assignedOtherRoles = countAssignedShiftsForEmployee(otherRoles, employeeId, operatingHours)
          + getOtherLocationShiftCount(state, employeeId);

        if (assignedThisRole + assignedOtherRoles >= normalizeShiftsPerWeek(employee)) {
          return;
        }

        nextRoleBucket[employeeId][day] = [...currentDay, shift];
      });

      return {
        ...state,
        schedule: {
          ...state.schedule,
          hasUnsavedChanges: true,
          status: "draft",
          assignments: setAssignmentsForRole(
            state.schedule.assignments,
            role,
            state.employees,
            nextRoleBucket,
            shiftTypes,
            operatingHours
          ),
        },
      };
    }
    case "UPDATE_SCHEDULE_NOTES": {
      return {
        ...state,
        schedule: {
          ...state.schedule,
          hasUnsavedChanges: true,
          status: "draft",
          notes: action.payload,
        },
      };
    }
    case "SAVE_SCHEDULE_DRAFT": {
      const teamRoles = getTeamRoles(state.settings, state.employees);
      const rolesWithSignal = getRolesWithSignal(state, teamRoles);

      if (!state.schedule.hasUnsavedChanges || !rolesWithSignal.length) {
        return state;
      }

      const savedAt = new Date().toISOString();
      const schedules = rolesWithSignal.reduce((acc, role) => {
        const existingRecord = acc.find((entry) => entry.id === buildScheduleRecordId(state.schedule.startDate, role));

        return upsertScheduleRecord(
          acc,
          buildScheduleRecordFromLiveSchedule(state.schedule, role, state.employees, state.settings, "draft", savedAt, existingRecord, state.currentLocationId)
        );
      }, state.schedules);

      return {
        ...state,
        schedules,
        schedule: {
          ...state.schedule,
          hasUnsavedChanges: false,
          status: "draft",
          lastSavedAt: savedAt,
        },
      };
    }
    case "PUBLISH_SCHEDULE": {
      const teamRoles = getTeamRoles(state.settings, state.employees);
      const rolesWithSignal = getRolesWithSignal(state, teamRoles);

      if (!rolesWithSignal.length) {
        return state;
      }

      // With an explicit role list (the §4 confirmation sheet) the caller has
      // already accepted the open shifts, so publish exactly those roles and
      // (re)write the rest of the signal roles as held-back drafts. Without a
      // list — the instant path — only a fully-covered week may go out.
      const explicitRoles = Array.isArray(action.payload?.roles) ? action.payload.roles : null;

      if (!explicitRoles) {
        const { totalRequired, totalOpen } = computeWeekCoverage(state, teamRoles);

        if (totalRequired === 0 || totalOpen > 0) {
          return state;
        }
      }

      const publishRoles = rolesWithSignal.filter((role) => (explicitRoles ?? rolesWithSignal).includes(role));

      if (!publishRoles.length) {
        return state;
      }

      const now = new Date().toISOString();
      const schedules = rolesWithSignal.reduce((acc, role) => {
        const existingRecord = acc.find((entry) => entry.id === buildScheduleRecordId(state.schedule.startDate, role));
        const status = publishRoles.includes(role) ? "published" : "draft";

        return upsertScheduleRecord(
          acc,
          buildScheduleRecordFromLiveSchedule(state.schedule, role, state.employees, state.settings, status, now, existingRecord, state.currentLocationId)
        );
      }, state.schedules);

      const summary = summarizeWeekRecords(schedules.filter((entry) => entry.startDate === state.schedule.startDate));

      return {
        ...state,
        schedules,
        schedule: {
          ...state.schedule,
          hasUnsavedChanges: false,
          status: summary.status,
          lastSavedAt: summary.lastSavedAt,
          lastPublishedAt: summary.lastPublishedAt,
        },
      };
    }
    // Reverts a just-published week to the exact records it had immediately
    // before PUBLISH_SCHEDULE (captured by the Scheduler for its undo toast).
    // Records created by that publish are dropped; the rest go back to draft.
    case "UNDO_PUBLISH": {
      const { startDate, records = [] } = action.payload ?? {};
      const schedules = [
        ...records,
        ...state.schedules.filter((entry) => entry.startDate !== startDate),
      ];
      const summary = summarizeWeekRecords(records);

      return {
        ...state,
        schedules,
        schedule: {
          ...state.schedule,
          hasUnsavedChanges: false,
          status: summary.status,
          lastSavedAt: summary.lastSavedAt,
          lastPublishedAt: summary.lastPublishedAt,
        },
      };
    }
    case "RESET_WEEK_DRAFT": {
      const shiftTypes = getShiftTypes(state.settings);
      const operatingHours = normalizeOperatingHours(state.settings.operatingHours);
      const teamRoles = getTeamRoles(state.settings, state.employees);

      return {
        ...state,
        schedule: {
          ...state.schedule,
          // Coverage targets are the Settings template's, not this week's, so
          // reset re-seeds them rather than zeroing them — it only clears the
          // week's own work (assignments + notes).
          roleRequirements: seedRoleRequirements({}, state.settings, teamRoles, shiftTypes, operatingHours),
          assignments: createEmptyAssignments(state.employees, teamRoles, operatingHours),
          notes: "",
          status: "draft",
          hasUnsavedChanges: false,
          lastSavedAt: null,
          lastPublishedAt: null,
          copiedFrom: null,
          copyConflicts: [],
        },
      };
    }
    // Removes a week's schedule records outright (as opposed to
    // RESET_WEEK_DRAFT, which keeps the row and empties it) — only ever
    // offered in the UI for a week that isn't published. A week inside the
    // default rolling window (last/this/next/+2/+3) just falls back to
    // "Not started"; one outside it disappears from the week picker.
    case "DELETE_SCHEDULE": {
      const { startDate } = action.payload;
      const schedules = state.schedules.filter(
        (entry) => !(entry.startDate === startDate && entry.locationId === state.currentLocationId)
      );

      if (startDate !== state.schedule.startDate) {
        return { ...state, schedules };
      }

      return applyWeekContext({ ...state, schedules }, startDate);
    }
    // Copy-last-week (§7): seed this week's assignments from the most recent
    // saved week, then validate every copied assignment against CURRENT
    // availability / status / role. Coverage targets always come from the
    // Settings template — template drift is never a conflict. Flagged
    // assignments stay on the canvas so the manager can see and resolve
    // them; getLiveCopyConflicts() is what's still outstanding.
    case "COPY_LAST_WEEK": {
      const currentStart = state.schedule.startDate;
      const locationSchedules = getLocationSchedules(state);
      const sourceStart = getPriorScheduledWeekStart(locationSchedules, currentStart);

      if (!currentStart || !sourceStart) {
        return state;
      }

      const shiftTypes = getShiftTypes(state.settings);
      const operatingHours = normalizeOperatingHours(state.settings.operatingHours);
      const teamRoles = getTeamRoles(state.settings, state.employees);
      const sourceByRole = Object.fromEntries(
        locationSchedules.filter((entry) => entry.startDate === sourceStart).map((entry) => [entry.role, entry])
      );
      const employeesById = Object.fromEntries(state.employees.map((employee) => [employee.id, employee]));

      const assignments = Object.fromEntries(teamRoles.map((role) => [
        role,
        normalizeRoleAssignments(sourceByRole[role]?.assignments ?? {}, state.employees, shiftTypes, operatingHours),
      ]));

      const copyConflicts = [];

      teamRoles.forEach((role) => {
        Object.entries(assignments[role]).forEach(([employeeId, byDay]) => {
          const employee = employeesById[employeeId];

          DAYS.forEach((day) => {
            (byDay[day] ?? []).forEach((shift) => {
              if (!employee || employee.status === "archived") {
                copyConflicts.push({
                  role, employeeId, day, shift, severity: "hard",
                  reason: employee ? `${employee.name} is no longer active` : "Employee no longer on the roster",
                });
              } else if (!(employee.roles ?? []).includes(role)) {
                copyConflicts.push({
                  role, employeeId, day, shift, severity: "hard",
                  reason: `${employee.name} no longer works ${role}`,
                });
              } else if (!(employee.availability?.[day] ?? []).includes(shift)) {
                copyConflicts.push({
                  role, employeeId, day, shift, severity: "soft",
                  reason: `${employee.name} · now off ${day}s`,
                });
              }
            });
          });
        });
      });

      return {
        ...state,
        schedule: {
          ...state.schedule,
          assignments,
          roleRequirements: seedRoleRequirements({}, state.settings, teamRoles, shiftTypes, operatingHours),
          copiedFrom: sourceStart,
          copyConflicts,
          status: "draft",
          hasUnsavedChanges: true,
        },
      };
    }
    case "RESOLVE_COPY_CONFLICT": {
      const { role, employeeId, day, shift } = action.payload ?? {};
      const copyConflicts = (state.schedule.copyConflicts ?? []).map((conflict) =>
        conflict.role === role
          && conflict.employeeId === employeeId
          && conflict.day === day
          && conflict.shift === shift
          ? { ...conflict, resolved: true }
          : conflict
      );

      return { ...state, schedule: { ...state.schedule, copyConflicts } };
    }
    // §6: "Mark called out" logs a durable event AND clears the assignment,
    // so the slot reads as genuinely open (needs coverage) rather than
    // quietly still-filled. The "needs coverage" flag is derived from an
    // unresolved row for the slot — not stored anywhere separately.
    case "MARK_CALLED_OUT": {
      const { employeeId, role, day, shift } = action.payload ?? {};
      const weekStartDate = state.schedule.startDate;
      const roleBucket = state.schedule.assignments?.[role] ?? {};
      const current = roleBucket[employeeId]?.[day] ?? [];

      if (!weekStartDate || !current.includes(shift)) {
        return state;
      }

      const id = buildCallOutId(weekStartDate, role, day, shift, employeeId);
      const record = {
        id,
        locationId: state.currentLocationId,
        weekStartDate,
        role,
        day,
        shift,
        employeeId,
        calledOutAt: new Date().toISOString(),
        resolvedVia: null,
        coveredBy: null,
      };
      const callOuts = [...state.callOuts.filter((entry) => entry.id !== id), record];

      return {
        ...state,
        callOuts,
        schedule: {
          ...state.schedule,
          hasUnsavedChanges: true,
          status: "draft",
          assignments: {
            ...state.schedule.assignments,
            [role]: {
              ...roleBucket,
              [employeeId]: {
                ...(roleBucket[employeeId] ?? {}),
                [day]: current.filter((entry) => entry !== shift),
              },
            },
          },
        },
      };
    }
    // A replacement was assigned to a called-out slot (Find replacement) —
    // mark every still-open call-out on that slot covered so the flag clears.
    case "RESOLVE_CALL_OUT": {
      const { role, day, shift, coveredBy } = action.payload ?? {};
      const weekStartDate = state.schedule.startDate;
      const matches = (entry) =>
        !entry.coveredBy
        && entry.weekStartDate === weekStartDate
        && entry.role === role
        && entry.day === day
        && entry.shift === shift;

      if (!state.callOuts.some(matches)) {
        return state;
      }

      const callOuts = state.callOuts.map((entry) =>
        matches(entry) ? { ...entry, coveredBy: coveredBy ?? null, resolvedVia: "manual" } : entry
      );

      return { ...state, callOuts };
    }
    // Replaces settings/employees/schedules wholesale with what was fetched
    // from Supabase for the current org, then rebuilds the live editing
    // canvas (schedule) for whichever week was already selected (or "this
    // week" on first load) from that data — mirrors what hydrateState used
    // to do from a localStorage blob, just sourced from the server instead.
    case "HYDRATE_FROM_SERVER": {
      const rawSettings = action.payload.settings ?? {};
      const schedules = action.payload.schedules;
      // Backfill the coverage template from saved history the first time an
      // org loads after this change; a template with any demand is left alone.
      const seededSettings = roleCoverageHasDemand(rawSettings.roleCoverage ?? {})
        ? rawSettings
        : { ...rawSettings, roleCoverage: deriveCoverageFromSchedules(schedules) };

      // Every org must have >=1 location. A bundle from a backend that
      // hasn't run migration 0007_locations.sql yet arrives with none —
      // synthesize a single implicit one from the org's legacy settings
      // columns, so a single-location org behaves identically either way.
      // See multi-location-data-model-spec.md.
      const rawLocations = action.payload.locations?.length
        ? action.payload.locations
        : [{
            id: state.currentLocationId || DEFAULT_LOCATION_ID,
            name: seededSettings.locationName || seededSettings.businessName || 'Main location',
            shiftDefs: seededSettings.shiftDefs,
            teamRoles: seededSettings.teamRoles,
            weekStartsOn: seededSettings.weekStartsOn,
            operatingHours: seededSettings.operatingHours,
            roleCoverage: seededSettings.roleCoverage,
          }];
      // The same coverage backfill, per real location: one with no demand
      // takes it from that location's own saved weeks. (Since 0007 every
      // org has real locations, so the org-level backfill above only ever
      // reaches the synthesized one.)
      const locations = rawLocations.map(normalizeLocation).map((location) => {
        if (!action.payload.locations?.length || roleCoverageHasDemand(location.roleCoverage)) {
          return location;
        }

        const locationSchedules = (schedules ?? []).filter((entry) => !entry.locationId || entry.locationId === location.id);

        return normalizeLocation({ ...location, roleCoverage: deriveCoverageFromSchedules(locationSchedules) });
      });
      const currentLocationId = locations.some((location) => location.id === state.currentLocationId)
        ? state.currentLocationId
        : locations[0]?.id ?? null;
      const currentLocation = locations.find((location) => location.id === currentLocationId) ?? locations[0];
      const settings = normalizeSettings(
        currentLocation ? applyLocationToSettings(seededSettings, currentLocation) : seededSettings
      );
      const shiftTypes = getShiftTypes(settings);
      // Any record hydrated with no locationId (pre-migration data, or a
      // just-synthesized implicit location) is assumed to belong to the
      // resolved current location — true by construction for every org that
      // only ever had one.
      const employees = action.payload.employees.map((employee) => normalizeEmployee(
        {
          ...employee,
          locationId: employee.locationId || currentLocationId,
          sharedLocationIds: employee.sharedLocationIds ?? [],
        },
        getAvailabilityShiftIds(settings),
      ));
      const scheduleRecords = (schedules ?? []).map((record) => ({
        ...record,
        locationId: record.locationId || currentLocationId,
      }));
      const callOuts = (action.payload.callOuts ?? []).map((callOut) => ({
        ...callOut,
        locationId: callOut.locationId || currentLocationId,
      }));
      const startDate = state.schedule.startDate || getCurrentWeekStartDate(settings.weekStartsOn);

      return applyWeekContext(
        { ...state, settings, locations, currentLocationId, employees, schedules: scheduleRecords, callOuts, isHydrated: true },
        startDate,
      );
    }
    // Applies one incoming Realtime row (another session's edit) into local
    // state. `table`/`row` are already mapped to this file's camelCase shape
    // by supabaseSync before dispatch, so this stays free of column names.
    case "SET_OTHER_LOCATION_SHIFTS": {
      const { locationId = null, startDate = "", counts = {} } = action.payload ?? {};

      return { ...state, otherLocationShifts: { locationId, startDate, counts } };
    }
    case "MERGE_SERVER_RECORD": {
      const { table, eventType, row } = action.payload;
      const shiftTypes = getShiftTypes(state.settings);

      if (table === "employees") {
        if (eventType === "DELETE") {
          return { ...state, employees: state.employees.filter((employee) => employee.id !== row.id) };
        }

        const existing = state.employees.find((employee) => employee.id === row.id);
        const merged = normalizeEmployee(
          { ...existing, ...row, availability: existing?.availability, sharedLocationIds: existing?.sharedLocationIds },
          getAvailabilityShiftIds(state.settings),
        );
        const employees = existing
          ? state.employees.map((employee) => (employee.id === row.id ? merged : employee))
          : [...state.employees, merged];

        return { ...state, employees };
      }

      if (table === "locations") {
        if (eventType === "DELETE") {
          return { ...state, locations: state.locations.filter((location) => location.id !== row.id) };
        }

        const merged = normalizeLocation(row);
        const exists = state.locations.some((location) => location.id === row.id);
        const locations = exists
          ? state.locations.map((location) => (location.id === row.id ? merged : location))
          : [...state.locations, merged];
        const nextState = { ...state, locations };

        // Another session editing the location I'm currently viewing should
        // update my `settings` merge too, the same way an incoming
        // schedule_records change re-derives the live canvas below.
        if (row.id !== state.currentLocationId) {
          return nextState;
        }

        return { ...nextState, settings: normalizeSettings(applyLocationToSettings(state.settings, merged)) };
      }

      // Folded into the matching employee's sharedLocationIds rather than
      // kept as its own list — see multi-location-data-model-spec.md §0.
      if (table === "employee_location_access") {
        const employees = state.employees.map((employee) => {
          if (employee.id !== row.employeeId) {
            return employee;
          }

          const sharedLocationIds = eventType === "DELETE"
            ? (employee.sharedLocationIds ?? []).filter((id) => id !== row.locationId)
            : getUniqueValues([...(employee.sharedLocationIds ?? []), row.locationId]);

          return { ...employee, sharedLocationIds };
        });

        return { ...state, employees };
      }

      if (table === "employee_availability") {
        const employees = state.employees.map((employee) =>
          employee.id === row.employeeId
            ? { ...employee, availability: normalizeAvailability(row.availability, getAvailabilityShiftIds(state.settings)) }
            : employee
        );

        return { ...state, employees };
      }

      if (table === "schedule_records") {
        const schedules = eventType === "DELETE"
          ? state.schedules.filter((entry) => entry.id !== row.id)
          : upsertScheduleRecord(state.schedules, row);

        return applyWeekContext({ ...state, schedules }, state.schedule.startDate);
      }

      if (table === "call_outs") {
        const callOuts = eventType === "DELETE"
          ? state.callOuts.filter((entry) => entry.id !== row.id)
          : [...state.callOuts.filter((entry) => entry.id !== row.id), row];

        return { ...state, callOuts };
      }

      return state;
    }
    default:
      return state;
  }
};

// Best-effort local mirror of the server bundle, per org. It is a crash /
// offline-reload cache only — not an offline-first write queue — so every
// access is guarded: private-mode and quota errors must not break the app.
export const mirrorKey = (orgId) => `shiftsizzle:mirror:${orgId}`;

export const readOrgMirror = (orgId) => {
  try {
    const raw = window.localStorage.getItem(mirrorKey(orgId));
    const parsed = raw ? JSON.parse(raw) : null;

    if (parsed && parsed.settings && Array.isArray(parsed.employees) && Array.isArray(parsed.schedules)) {
      // `locations` defaults to [] (not undefined) for a mirror written
      // before this change — HYDRATE_FROM_SERVER already treats an empty
      // array as "synthesize one", same as a pre-migration server bundle.
      return { callOuts: [], locations: [], ...parsed };
    }
  } catch (error) {
    console.warn('Could not read local schedule mirror', error);
  }

  return null;
};

export const writeOrgMirror = (orgId, { settings, locations = [], employees, schedules, callOuts = [] }) => {
  try {
    window.localStorage.setItem(mirrorKey(orgId), JSON.stringify({ settings, locations, employees, schedules, callOuts }));
  } catch (error) {
    console.warn('Could not write local schedule mirror', error);
  }
};

export const AppStateProvider = ({ children }) => {
  const { membership } = useAuth();
  const orgId = membership?.orgId ?? null;
  const canSeeContacts = membership?.accountRole !== 'staff';
  const [state, dispatch] = useReducer(appStateReducer, undefined, createDefaultState);
  // Transient, UI-only. Kept out of the reducer (and the mirror) so setting
  // it never re-triggers the push effect. 'saved' | 'saving' | 'offline' | 'error'.
  const [syncStatus, setSyncStatus] = useState('saved');
  const autosaveTimerRef = useRef(null);
  const syncTimerRef = useRef(null);
  const previousSyncedRef = useRef({ employees: [], schedules: [], settings: null, callOuts: [], locations: [] });
  const skipNextSyncRef = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;

  // Load this org's data once we know who's signed in, and keep listening
  // for other sessions' changes to it (manager + staff can be editing at
  // the same time now, unlike the old single-user localStorage app).
  useEffect(() => {
    if (!orgId) {
      return undefined;
    }

    let isCurrent = true;

    fetchOrgBundle(orgId, { canSeeContacts })
      .then((bundle) => {
        if (!isCurrent) {
          return;
        }

        skipNextSyncRef.current = true;
        setSyncStatus('saved');
        dispatch({ type: "HYDRATE_FROM_SERVER", payload: bundle });
      })
      .catch((error) => {
        if (!isCurrent) {
          return;
        }

        // Server unreachable: fall back to the last local mirror so the app
        // still opens, and flag that edits aren't syncing yet.
        const mirrored = readOrgMirror(orgId);

        if (mirrored) {
          skipNextSyncRef.current = true;
          setSyncStatus('offline');
          dispatch({ type: "HYDRATE_FROM_SERVER", payload: mirrored });
        } else {
          // No server, no cache: still mark the app hydrated so it renders
          // its empty/first-run state instead of hanging on the loader.
          setSyncStatus('error');
          console.error('Failed to load org bundle from Supabase', error);
          skipNextSyncRef.current = true;
          dispatch({ type: "HYDRATE_FROM_SERVER", payload: { settings: {}, employees: [], schedules: [] } });
        }
      });

    const unsubscribe = subscribeToOrgChanges(orgId, (change) => {
      skipNextSyncRef.current = true;
      dispatch({ type: "MERGE_SERVER_RECORD", payload: change });
    });

    return () => {
      isCurrent = false;
      unsubscribe();
    };
  }, [orgId, canSeeContacts]);

  // Weekly limits count shifts at the organisation's other locations too.
  // A manager may not be able to read those schedules, so only the counts
  // are fetched, when the location or week changes. Staff don't need them.
  const countsLocationId = state.currentLocationId;
  const countsStartDate = state.schedule.startDate;
  const countsEndDate = state.schedule.endDate;
  useEffect(() => {
    if (!orgId || !canSeeContacts || !state.isHydrated || !countsLocationId || !countsStartDate || !countsEndDate) {
      return undefined;
    }

    let isCurrent = true;

    fetchOtherLocationShiftCounts(countsLocationId, countsStartDate, countsEndDate).then((result) => {
      if (!isCurrent) {
        return;
      }

      if (result.error) {
        console.warn('Could not load shifts at other locations', result.error);
      }

      dispatch({
        type: "SET_OTHER_LOCATION_SHIFTS",
        payload: { locationId: countsLocationId, startDate: countsStartDate, counts: result.counts ?? {} },
      });
    });

    return () => {
      isCurrent = false;
    };
  }, [orgId, canSeeContacts, state.isHydrated, countsLocationId, countsStartDate, countsEndDate]);

  // Diffs the current bundle against what was last confirmed on the server
  // and writes only what changed. `force` re-sends everything (used on
  // reconnect). Resolves after every write settles; on any failure the
  // "last synced" marker is NOT advanced, so the next run retries.
  const flushToServer = useCallback(async (force = false) => {
    if (!orgId) {
      return;
    }

    const { employees, schedules, settings, callOuts, locations } = stateRef.current;
    const previous = force
      ? { employees: [], schedules: [], settings: null, callOuts: [], locations: [] }
      : previousSyncedRef.current;

    setSyncStatus('saving');

    const pending = [];

    // Location-scoped settings edits (Settings save projects onto the
    // current location — see UPDATE_SETTINGS) sync here, independent of the
    // still-current org-row settings push below.
    (locations ?? []).forEach((location) => {
      const previousLocation = (previous.locations ?? []).find((entry) => entry.id === location.id);

      if (!previousLocation || JSON.stringify(previousLocation) !== JSON.stringify(location)) {
        pending.push(upsertLocationRow(orgId, location));
      }
    });

    employees.forEach((employee) => {
      const { availability, ...core } = employee;
      const previousEmployee = previous.employees.find((entry) => entry.id === employee.id);
      const previousCore = previousEmployee ? { ...previousEmployee, availability: undefined } : null;

      if (!previousEmployee || JSON.stringify(previousCore) !== JSON.stringify({ ...core, availability: undefined })) {
        pending.push(upsertEmployeeRow(orgId, employee));
      }

      if (!previousEmployee || JSON.stringify(previousEmployee.availability) !== JSON.stringify(availability)) {
        pending.push(upsertAvailabilityRow(orgId, employee.id, availability));
      }
    });

    schedules.forEach((record) => {
      const previousRecord = previous.schedules.find((entry) => entry.id === record.id);

      if (!previousRecord || JSON.stringify(previousRecord) !== JSON.stringify(record)) {
        pending.push(upsertScheduleRecordRow(orgId, record));
      }
    });

    previous.schedules.forEach((previousRecord) => {
      const stillExists = schedules.some((entry) => entry.id === previousRecord.id);

      if (!stillExists) {
        pending.push(deleteScheduleRecordRow(orgId, previousRecord));
      }
    });

    (callOuts ?? []).forEach((callOut) => {
      const previousCallOut = (previous.callOuts ?? []).find((entry) => entry.id === callOut.id);

      if (!previousCallOut || JSON.stringify(previousCallOut) !== JSON.stringify(callOut)) {
        pending.push(upsertCallOutRow(orgId, callOut));
      }
    });

    if (!previous.settings || JSON.stringify(previous.settings) !== JSON.stringify(settings)) {
      pending.push(updateOrganizationSettings(orgId, settings));
    }

    if (pending.length === 0) {
      setSyncStatus('saved');
      return;
    }

    const failed = (await Promise.all(pending)).some(Boolean);

    if (failed) {
      setSyncStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error');
      return;
    }

    previousSyncedRef.current = { employees, schedules, settings, callOuts, locations };
    setSyncStatus('saved');
  }, [orgId]);

  // Push local edits to Supabase — debounced so a burst of edits (e.g.
  // toggling several assignment cells) becomes one write per row, not one
  // per click. Skipped for the state change right after a server
  // hydrate/merge, since that data just came FROM the server.
  useEffect(() => {
    if (!orgId) {
      return undefined;
    }

    if (skipNextSyncRef.current) {
      skipNextSyncRef.current = false;
      previousSyncedRef.current = {
        employees: state.employees,
        schedules: state.schedules,
        settings: state.settings,
        callOuts: state.callOuts,
        locations: state.locations,
      };
      return undefined;
    }

    window.clearTimeout(syncTimerRef.current);
    syncTimerRef.current = window.setTimeout(() => flushToServer(false), SYNC_DEBOUNCE_MS);

    return () => window.clearTimeout(syncTimerRef.current);
  }, [state, orgId, flushToServer]);

  // Write-through local mirror: every confirmed bundle is cached so a later
  // reload survives the server being unreachable. Best-effort only.
  useEffect(() => {
    if (!orgId || !state.isHydrated) {
      return;
    }

    writeOrgMirror(orgId, state);
  }, [orgId, state.isHydrated, state.settings, state.locations, state.employees, state.schedules, state.callOuts]);

  // Retry the full bundle as soon as the browser reports a connection back.
  useEffect(() => {
    if (!orgId || typeof window === 'undefined') {
      return undefined;
    }

    const onOnline = () => flushToServer(true);

    window.addEventListener('online', onOnline);

    return () => window.removeEventListener('online', onOnline);
  }, [orgId, flushToServer]);

  // Silent autosave: after a short idle window, commit the in-progress week
  // into schedules[] (the same records Schedule history reads) so work is
  // never lost even if the user never clicks "Save draft".
  useEffect(() => {
    window.clearTimeout(autosaveTimerRef.current);

    if (!state.schedule.hasUnsavedChanges) {
      return undefined;
    }

    autosaveTimerRef.current = window.setTimeout(() => {
      dispatch({ type: "SAVE_SCHEDULE_DRAFT" });
    }, AUTOSAVE_DEBOUNCE_MS);

    return () => window.clearTimeout(autosaveTimerRef.current);
  }, [state.schedule]);

  const value = useMemo(() => ({ state, dispatch, syncStatus }), [state, syncStatus]);

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
};

export const useAppState = () => {
  const context = useContext(AppStateContext);

  if (!context) {
    throw new Error("useAppState must be used within an AppStateProvider");
  }

  return context;
};
