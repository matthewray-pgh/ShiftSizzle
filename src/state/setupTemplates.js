import { buildShiftDefs, DAYS } from "./AppState";

// Business-type starter templates (§ schedule fast-start). Each one is a
// compact definition — shift labels + optional times, the roles that matter,
// weekday/weekend hours, and a per-role-per-shift headcount — that expands
// into a full `UPDATE_SETTINGS` payload. The point is to replace ~50 hand
// interactions in Settings (hours for 7 days, a 5x7x3 coverage grid) with a
// single tap plus review.
//
// `coverage` is stated once per (role, shift) and applied to every open day;
// the manager tunes per-day afterward in Settings if they need to.

const WEEKEND = new Set(["Saturday", "Sunday"]);

// Numbers start lean: a first draft a small business could believe, a few
// dozen shifts a week (see setupTemplates.test.js for each total). Shift
// names are only suggestions; the owner renames them in setup.
const TEMPLATE_DEFS = {
  "full-service-restaurant": {
    label: "Full-service restaurant",
    description: "Lunch and dinner, table service",
    shiftTypes: ["Opening", "Midday", "Closing"],
    shiftTimes: {
      Opening: { startTime: "10:00", endTime: "" },
      Midday: { startTime: "12:00", endTime: "" },
      Closing: { startTime: "16:00", endTime: "" },
    },
    teamRoles: ["Manager", "Server", "Host", "Bartender", "Cook"],
    hours: {
      weekday: { openTime: "11:00", closeTime: "22:00" },
      weekend: { openTime: "10:00", closeTime: "23:00" },
      closedDays: [],
    },
    coverage: {
      Server: { Opening: 1, Midday: 1, Closing: 1 },
      Cook: { Opening: 1, Closing: 1 },
    },
  },
  "cafe": {
    label: "Cafe or coffee shop",
    description: "Early open, counter service",
    shiftTypes: ["Opening", "Midday", "Closing"],
    shiftTimes: {
      Opening: { startTime: "06:00", endTime: "" },
      Midday: { startTime: "10:00", endTime: "" },
      Closing: { startTime: "14:00", endTime: "" },
    },
    teamRoles: ["Shift Lead", "Barista", "Cook"],
    hours: {
      weekday: { openTime: "06:00", closeTime: "18:00" },
      weekend: { openTime: "07:00", closeTime: "17:00" },
      closedDays: [],
    },
    coverage: {
      "Shift Lead": { Opening: 1 },
      Barista: { Opening: 1, Midday: 1, Closing: 1 },
    },
  },
  "bar": {
    label: "Bar or pub",
    description: "Afternoons to late night, closed Mondays",
    shiftTypes: ["Opening", "Closing"],
    shiftTimes: {
      Opening: { startTime: "15:00", endTime: "" },
      Closing: { startTime: "20:00", endTime: "" },
    },
    teamRoles: ["Manager", "Bartender", "Server", "Security"],
    hours: {
      weekday: { openTime: "15:00", closeTime: "00:00" },
      weekend: { openTime: "13:00", closeTime: "02:00" },
      closedDays: ["Monday"],
    },
    coverage: {
      Bartender: { Opening: 1, Closing: 2 },
      Server: { Opening: 1 },
      Security: { Closing: 1 },
    },
  },
  "quick-service": {
    label: "Quick-service or counter",
    description: "Fast counter service with a lunch rush",
    shiftTypes: ["Opening", "Midday", "Closing"],
    shiftTimes: {
      Opening: { startTime: "07:00", endTime: "" },
      Midday: { startTime: "11:00", endTime: "" },
      Closing: { startTime: "15:00", endTime: "" },
    },
    teamRoles: ["Shift Lead", "Cashier", "Cook"],
    hours: {
      weekday: { openTime: "07:00", closeTime: "21:00" },
      weekend: { openTime: "08:00", closeTime: "21:00" },
      closedDays: [],
    },
    coverage: {
      Cashier: { Opening: 1, Midday: 1, Closing: 1 },
      Cook: { Opening: 1, Closing: 1 },
    },
  },
  "pizza-delivery": {
    label: "Pizza or delivery",
    description: "Phone and online orders, dinner rush, drivers",
    shiftTypes: ["Lunch", "Dinner", "Late"],
    shiftTimes: {
      Lunch: { startTime: "10:30", endTime: "" },
      Dinner: { startTime: "16:00", endTime: "" },
      Late: { startTime: "20:00", endTime: "" },
    },
    teamRoles: ["Manager", "Cook", "Driver", "Cashier"],
    hours: {
      weekday: { openTime: "10:30", closeTime: "23:00" },
      weekend: { openTime: "10:30", closeTime: "01:00" },
      closedDays: [],
    },
    coverage: {
      Cook: { Lunch: 1, Dinner: 1 },
      Driver: { Dinner: 1, Late: 1 },
      Cashier: { Dinner: 1 },
    },
  },
  "retail": {
    label: "Retail store",
    description: "An opening and a closing shift, every day",
    shiftTypes: ["Opening", "Closing"],
    shiftTimes: {
      Opening: { startTime: "09:00", endTime: "" },
      Closing: { startTime: "14:00", endTime: "" },
    },
    teamRoles: ["Manager", "Sales Associate", "Stock"],
    hours: {
      weekday: { openTime: "09:00", closeTime: "19:00" },
      weekend: { openTime: "10:00", closeTime: "18:00" },
      closedDays: [],
    },
    coverage: {
      Manager: { Opening: 1 },
      "Sales Associate": { Opening: 1, Closing: 1 },
    },
  },
};

export const SETUP_TEMPLATE_IDS = Object.keys(TEMPLATE_DEFS);

// Menu data for a template picker — no grids, just what a person chooses from.
export const SETUP_TEMPLATES = SETUP_TEMPLATE_IDS.map((id) => ({
  id,
  label: TEMPLATE_DEFS[id].label,
  description: TEMPLATE_DEFS[id].description,
  roles: [...TEMPLATE_DEFS[id].teamRoles],
  shiftTypes: [...TEMPLATE_DEFS[id].shiftTypes],
}));

export const getSetupTemplate = (templateId) => TEMPLATE_DEFS[templateId] ?? null;

// Expand `hours` (weekday/weekend slots + closed days) into a full 7-day
// operatingHours map.
export const buildTemplateOperatingHours = (hours = {}) =>
  Object.fromEntries(
    DAYS.map((day) => {
      if ((hours.closedDays ?? []).includes(day)) {
        return [day, { isOpen: false, openTime: "", closeTime: "" }];
      }

      const slot = (WEEKEND.has(day) ? hours.weekend : hours.weekday) ?? hours.weekday ?? {};

      return [
        day,
        {
          isOpen: true,
          openTime: slot.openTime ?? "",
          closeTime: slot.closeTime ?? "",
        },
      ];
    })
  );

// Expand the per-(role, shift) `coverage` spec into a full
// { [role]: { [day]: { [shift]: count } } } grid. Closed days get zeros so
// the grid stays well-formed; the template's non-zero intent is preserved on
// open days only.
export const buildTemplateRoleCoverage = (coverage = {}, operatingHours = {}) =>
  Object.fromEntries(
    Object.entries(coverage).map(([role, byShift]) => [
      role,
      Object.fromEntries(
        DAYS.map((day) => [
          day,
          Object.fromEntries(
            Object.keys(byShift).map((shift) => [
              shift,
              operatingHours[day]?.isOpen ? Math.max(0, Number(byShift[shift]) || 0) : 0,
            ])
          ),
        ])
      ),
    ])
  );

// { role: { "<shift name>": n } } -> { role: { "<shift id>": n } }, dropping
// names that aren't in `shiftDefs`. Removed shifts are never used.
export const coverageByShiftId = (coverage = {}, shiftDefs = []) => {
  const idByName = new Map(shiftDefs.filter((shiftDef) => !shiftDef.removed).map((shiftDef) => [shiftDef.name, shiftDef.id]));

  return Object.fromEntries(
    Object.entries(coverage).map(([role, byName]) => [
      role,
      Object.fromEntries(
        Object.entries(byName ?? {})
          .filter(([name]) => idByName.has(name))
          .map(([name, count]) => [idByName.get(name), count])
      ),
    ])
  );
};

// The full settings payload for a `UPDATE_SETTINGS` dispatch. `weekStartsOn`
// is only filled when the org hasn't picked one yet, so re-applying a
// template never silently moves an established week boundary. Pass
// `weekStartsOn` in `overrides` to honor an explicit choice (e.g. from the
// setup wizard).
export const settingsFromTemplate = (templateId, { currentSettings = {}, weekStartsOn, orgShiftDefs = [] } = {}) => {
  const def = TEMPLATE_DEFS[templateId];

  if (!def) {
    return null;
  }

  const operatingHours = buildTemplateOperatingHours(def.hours);
  // Templates are written with shift names; settings use ids (see
  // buildShiftDefs for how each one is picked).
  const shiftDefs = buildShiftDefs(
    def.shiftTypes.map((name) => ({
      name,
      start: def.shiftTimes?.[name]?.startTime ?? "",
      end: def.shiftTimes?.[name]?.endTime ?? "",
    })),
    currentSettings.shiftDefs,
    orgShiftDefs,
  );

  return {
    shiftDefs,
    teamRoles: [...def.teamRoles],
    operatingHours,
    roleCoverage: buildTemplateRoleCoverage(coverageByShiftId(def.coverage, shiftDefs), operatingHours),
    weekStartsOn: weekStartsOn || currentSettings.weekStartsOn || "Monday",
  };
};

// ---- People needed per shift (the setup wizard's Shifts step) ----
//
// The wizard shows one number per shift: the total across roles, the same
// on every open day. `counts` is { [role]: n } for one shift; `roles` is the
// location's role order (the template's order once a template is applied).

export const totalPeople = (counts = {}) =>
  Object.values(counts).reduce((sum, count) => sum + Math.max(0, Number(count) || 0), 0);

// The role with the most people on the shift; on a tie, the first in
// `roles`. With nobody on the shift yet, the first role.
export const mainRoleForShift = (counts = {}, roles = []) =>
  roles.reduce((best, role) => (best === null || (Number(counts[role]) || 0) > (Number(counts[best]) || 0) ? role : best), null);

// "Server 1 · Cook 1", in `roles` order, leaving out roles with nobody.
export const describeBreakdown = (counts = {}, roles = []) =>
  roles.filter((role) => Number(counts[role]) > 0).map((role) => `${role} ${counts[role]}`).join(" · ");

// One more person: on the main role.
export const addPerson = (counts = {}, roles = []) => {
  const role = mainRoleForShift(counts, roles);

  return role ? { ...counts, [role]: (Number(counts[role]) || 0) + 1 } : { ...counts };
};

// One fewer person: from the last role in `roles` that has anyone, so
// lowering the total walks back through the roles in reverse order.
export const removePerson = (counts = {}, roles = []) => {
  const role = [...roles].reverse().find((entry) => Number(counts[entry]) > 0);

  return role ? { ...counts, [role]: Number(counts[role]) - 1 } : { ...counts };
};

// Shifts a week for a role-coverage grid: every role, open day and shift.
export const weeklyShiftCount = (roleCoverage = {}, operatingHours = {}, shiftIds = null) =>
  Object.values(roleCoverage).reduce((total, byDay) => total + DAYS.reduce((dayTotal, day) => {
    if (!operatingHours?.[day]?.isOpen) {
      return dayTotal;
    }

    return dayTotal + Object.entries(byDay?.[day] ?? {})
      .filter(([shiftId]) => !shiftIds || shiftIds.includes(shiftId))
      .reduce((sum, [, count]) => sum + Math.max(0, Number(count) || 0), 0);
  }, 0), 0);

// About how many people that many shifts needs at `usual` shifts each.
export const estimatePeopleNeeded = (weeklyShifts, usual) =>
  weeklyShifts > 0 ? Math.ceil(weeklyShifts / Math.max(1, Number(usual) || 1)) : 0;

// What the people added so far could cover between them: the sum of their
// weekly limits (a limit of 0 means "not scheduled yet" and adds nothing).
export const teamCapacity = (people = []) =>
  people.reduce((sum, person) => sum + Math.max(0, Math.round(Number(person.shiftsPerWeek) || 0)), 0);
