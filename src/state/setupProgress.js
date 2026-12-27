import { DAYS } from "./AppState";

// What setup remembers between visits, on this device only (localStorage).
// Progress doesn't follow someone to another device: there it starts again
// at Business, showing whatever is already set up, so nothing is skipped
// and nothing is lost.
//
// Per organisation and location:
//   { step, appliedTemplateId, finished }
//     step              — the step to resume at (the last one reached)
//     appliedTemplateId — the business type (or "ai") last applied, so going
//                         back to Business and pressing Continue again doesn't
//                         re-apply it over edits
//     finished          — setup reached "Continue with this draft"
// Plus, separately, whether Home's "Next steps" card was dismissed.

export const SETUP_STEPS = ["business", "hours", "shifts", "team", "done"];

const PREFIX = "shiftsizzle.setup.v1";

const keyFor = (kind, orgId, locationId) => `${PREFIX}.${kind}.${orgId || "org"}.${locationId || "location"}`;

const readJson = (key) => {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const writeJson = (key, value) => {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Private browsing or a full quota: setup still works, it just won't
    // remember where it was.
  }
};

export const readSetupProgress = (orgId, locationId) => {
  const stored = readJson(keyFor("progress", orgId, locationId)) ?? {};

  return {
    step: SETUP_STEPS.includes(stored.step) ? stored.step : null,
    appliedTemplateId: typeof stored.appliedTemplateId === "string" ? stored.appliedTemplateId : "",
    finished: Boolean(stored.finished),
  };
};

export const writeSetupProgress = (orgId, locationId, patch) => {
  const next = { ...readSetupProgress(orgId, locationId), ...patch };
  writeJson(keyFor("progress", orgId, locationId), next);
  return next;
};

export const isNextStepsDismissed = (orgId, locationId) =>
  Boolean(readJson(keyFor("next-steps", orgId, locationId))?.dismissed);

export const dismissNextSteps = (orgId, locationId) =>
  writeJson(keyFor("next-steps", orgId, locationId), { dismissed: true });

// How full the loaded week is, per open day and in total: `required` is the
// people needed, `filled` the ones assigned to a needed place (extra people
// on a shift don't count twice).
export const getWeekFill = (schedule = {}, operatingHours = {}, weekDays = DAYS) => {
  const requirements = schedule.roleRequirements ?? {};
  const assignments = schedule.assignments ?? {};
  const byDay = weekDays
    .filter((day) => operatingHours?.[day]?.isOpen)
    .map((day) => {
      let required = 0;
      let filled = 0;

      Object.entries(requirements).forEach(([role, grid]) => {
        Object.entries(grid?.[day] ?? {}).forEach(([shiftId, count]) => {
          const needed = Math.max(0, Number(count) || 0);
          const assigned = Object.values(assignments[role] ?? {})
            .filter((days) => (days?.[day] ?? []).includes(shiftId)).length;

          required += needed;
          filled += Math.min(needed, assigned);
        });
      });

      return { day, required, filled };
    });

  return {
    byDay,
    required: byDay.reduce((sum, entry) => sum + entry.required, 0),
    filled: byDay.reduce((sum, entry) => sum + entry.filled, 0),
  };
};
