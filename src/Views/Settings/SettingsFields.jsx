import { useEffect, useMemo, useState } from 'react';

import { Button, CoverageHeatmap, DayHoursRow, InputField } from '../../Components';
import { createShiftId, DAYS, getShiftTypes, getWeekDays } from '../../state/AppState';

const emptyCoverageRow = (shiftTypes) => Object.fromEntries(shiftTypes.map((shift) => [shift, 0]));
const WEEKEND = ['Saturday', 'Sunday'];

// The shifts in use. A removed shift stays in the list, marked
// `removed: true`, so past weeks keep its name; it isn't shown here.
const activeShifts = (shiftDefs = []) => shiftDefs.filter((shiftDef) => !shiftDef.removed);

// Why a shift's name can't be saved as typed, or '' if it can.
const shiftNameError = (shiftDefs, shiftDef) => {
  const name = shiftDef.name.trim();

  if (!name) {
    return 'Give this shift a name.';
  }

  return activeShifts(shiftDefs).some((other) => other.id !== shiftDef.id && other.name.trim() === name)
    ? 'Another shift already has this name.'
    : '';
};

// Owns the draft-settings form and every mutator for it — shared by the
// Settings page (all sections visible, one big save bar) and the setup
// wizard (one section per step, each step's Continue commits immediately).
// Keeping this in one place is the whole point: there is exactly one
// implementation of "edit shift types" / "edit hours" / etc. in the app,
// not two that can quietly drift apart.
export const useSettingsForm = (state) => {
  const [form, setForm] = useState(state.settings);
  const [justSaved, setJustSaved] = useState(false);
  const [newShiftType, setNewShiftType] = useState('');
  const [newTeamRole, setNewTeamRole] = useState('');

  const derivedWeekEnd = form.weekStartsOn ? DAYS[(DAYS.indexOf(form.weekStartsOn) + 6) % DAYS.length] : '';
  const formShiftIds = getShiftTypes(form);

  // One role's total headcount across the open week.
  const coverageTotalFor = (role) =>
    DAYS.reduce((total, day) => (
      form.operatingHours?.[day]?.isOpen
        ? total + formShiftIds.reduce((dayTotal, shift) => dayTotal + (Number(form.roleCoverage?.[role]?.[day]?.[shift]) || 0), 0)
        : total
    ), 0);

  // A role can't be removed while an active employee still holds it.
  // Archived employees and past schedule history don't count — removing a
  // role from this list doesn't touch historical schedule records (they
  // keep their own `role` field regardless), so there's nothing to protect
  // there.
  const rolesInUse = useMemo(() => {
    const used = new Set();
    state.employees
      .filter((employee) => employee.status !== 'archived')
      .forEach((employee) => (employee.roles ?? []).forEach((role) => used.add(role)));
    return used;
  }, [state.employees]);

  useEffect(() => {
    setForm(state.settings);
    setNewShiftType('');
    setNewTeamRole('');
  }, [state.settings]);

  const workspaceDirty = ['businessName', 'locationName'].some((field) => form[field] !== state.settings[field]);
  const shiftsDirty = JSON.stringify(form.shiftDefs) !== JSON.stringify(state.settings.shiftDefs);
  const shiftNamesValid = activeShifts(form.shiftDefs).every((shiftDef) => !shiftNameError(form.shiftDefs, shiftDef));
  const rolesDirty = JSON.stringify(form.teamRoles) !== JSON.stringify(state.settings.teamRoles);
  const coverageDirty = JSON.stringify(form.roleCoverage ?? {}) !== JSON.stringify(state.settings.roleCoverage ?? {});
  const schedulingDirty = form.weekStartsOn !== state.settings.weekStartsOn;
  const hoursDirty = JSON.stringify(form.operatingHours) !== JSON.stringify(state.settings.operatingHours);
  const isDirty = workspaceDirty || shiftsDirty || rolesDirty || coverageDirty || schedulingDirty || hoursDirty;
  const canSave = isDirty && shiftNamesValid && !(schedulingDirty && !form.weekStartsOn);

  const updateForm = (field, value) => {
    setJustSaved(false);
    setForm((currentForm) => ({ ...currentForm, [field]: value }));
  };

  const updateShiftDefs = (update) => {
    setJustSaved(false);
    setForm((currentForm) => ({ ...currentForm, shiftDefs: update(currentForm.shiftDefs ?? []) }));
  };

  const updateShiftDef = (shiftId, update) =>
    updateShiftDefs((shiftDefs) => shiftDefs.map((shiftDef) => (shiftDef.id === shiftId ? update(shiftDef) : shiftDef)));

  // Adding back a shift that was removed, by its name, reuses its id and
  // clears the flag, so past weeks and availability link up again. It moves
  // to the end, as a new shift would.
  const addShiftType = () => {
    const name = newShiftType.trim();

    if (!name || activeShifts(form.shiftDefs).some((shiftDef) => shiftDef.name.trim() === name)) {
      return;
    }

    updateShiftDefs((shiftDefs) => {
      const previous = shiftDefs.find((shiftDef) => shiftDef.removed && shiftDef.name.trim() === name);

      if (!previous) {
        return [...shiftDefs, { id: createShiftId(), name, start: '', end: '' }];
      }

      const { removed: _removed, ...restored } = previous;

      return [...shiftDefs.filter((shiftDef) => shiftDef.id !== previous.id), restored];
    });
    setNewShiftType('');
  };

  // A saved shift is marked removed rather than dropped; one added since
  // the last save is just dropped.
  const removeShiftType = (shiftId) => {
    if (activeShifts(form.shiftDefs).length <= 1) {
      return;
    }

    const saved = (state.settings.shiftDefs ?? []).some((shiftDef) => shiftDef.id === shiftId);

    updateShiftDefs((shiftDefs) => (saved
      ? shiftDefs.map((shiftDef) => (shiftDef.id === shiftId ? { ...shiftDef, removed: true } : shiftDef))
      : shiftDefs.filter((shiftDef) => shiftDef.id !== shiftId)));
  };

  // Renaming keeps the id, so every schedule, past ones included, shows the
  // new name.
  const renameShift = (shiftId, name) => updateShiftDef(shiftId, (shiftDef) => ({ ...shiftDef, name }));

  // `field` is 'start' or 'end'. Both are optional; an empty field just
  // means "no time set".
  const updateShiftTime = (shiftId, field, value) =>
    updateShiftDef(shiftId, (shiftDef) => ({ ...shiftDef, [field]: value }));

  // A day whose times differ from the usual ones. The fields start from the
  // usual times (not blank — see ShiftTypesFields, which pre-fills the same
  // way), so editing one field keeps the other at whatever's in effect.
  // Once both match the usual times again, the day is dropped rather than
  // kept as a no-op copy.
  const updateShiftDayTime = (shiftId, day, field, value) =>
    updateShiftDef(shiftId, (shiftDef) => {
      const byDay = { ...(shiftDef.byDay ?? {}) };
      const current = byDay[day] ?? { start: shiftDef.start ?? '', end: shiftDef.end ?? '' };
      const nextDay = { ...current, [field]: value };

      if (nextDay.start === (shiftDef.start ?? '') && nextDay.end === (shiftDef.end ?? '')) {
        delete byDay[day];
      } else {
        byDay[day] = nextDay;
      }

      const { byDay: _previous, ...rest } = shiftDef;

      return Object.keys(byDay).length ? { ...rest, byDay } : rest;
    });

  const addTeamRole = () => {
    const nextTeamRole = newTeamRole.trim();

    if (!nextTeamRole || form.teamRoles.includes(nextTeamRole)) {
      return;
    }

    updateForm('teamRoles', [...form.teamRoles, nextTeamRole]);
    setNewTeamRole('');
  };

  const removeTeamRole = (roleToRemove) => {
    if (form.teamRoles.length <= 1 || rolesInUse.has(roleToRemove)) {
      return;
    }

    updateForm('teamRoles', form.teamRoles.filter((role) => role !== roleToRemove));
  };

  const setCoverageGrid = (role, nextGrid) => {
    updateForm('roleCoverage', {
      ...(form.roleCoverage ?? {}),
      [role]: nextGrid,
    });
  };

  const updateCoverage = (role, day, shift, rawValue) => {
    const value = Math.max(0, parseInt(rawValue, 10) || 0);
    const currentGrid = form.roleCoverage?.[role] ?? {};

    setCoverageGrid(role, {
      ...currentGrid,
      [day]: { ...emptyCoverageRow(formShiftIds), ...(currentGrid[day] ?? {}), [shift]: value },
    });
  };

  // Copies one day's targets, every role, onto the rest of the week.
  const applyDayCoverageToAllDays = (sourceDay) => {
    updateForm('roleCoverage', Object.fromEntries(form.teamRoles.map((role) => {
      const sourceRow = { ...emptyCoverageRow(formShiftIds), ...(form.roleCoverage?.[role]?.[sourceDay] ?? {}) };

      return [role, Object.fromEntries(DAYS.map((day) => [day, { ...sourceRow }]))];
    })));
  };

  const updateOperatingHours = (day, field, value) => {
    updateForm('operatingHours', {
      ...form.operatingHours,
      [day]: {
        ...form.operatingHours[day],
        [field]: value,
      },
    });
  };

  // A new org's operating hours start blank on purpose (we don't guess hours
  // it never confirmed). These one-tap presets are the fast way in — set a
  // common pattern, then adjust the days that differ.
  const applyHoursPreset = (preset) => {
    const open = { isOpen: true, openTime: '09:00', closeTime: '17:00' };
    const closed = { isOpen: false, openTime: '', closeTime: '' };
    const byPreset = {
      weekdays: (day) => (WEEKEND.includes(day) ? { ...closed } : { ...open }),
      everyday: () => ({ ...open }),
      closed: () => ({ ...closed }),
    };

    updateForm('operatingHours', Object.fromEntries(DAYS.map((day) => [day, byPreset[preset](day)])));
  };

  const toggleOperatingDay = (day) => {
    updateOperatingHours(day, 'isOpen', !form.operatingHours[day].isOpen);
  };

  const discard = () => {
    setForm(state.settings);
    setJustSaved(false);
  };

  return {
    form,
    justSaved,
    setJustSaved,
    newShiftType,
    setNewShiftType,
    newTeamRole,
    setNewTeamRole,
    derivedWeekEnd,
    coverageTotalFor,
    rolesInUse,
    workspaceDirty,
    shiftsDirty,
    rolesDirty,
    coverageDirty,
    schedulingDirty,
    hoursDirty,
    isDirty,
    canSave,
    updateForm,
    shiftNamesValid,
    addShiftType,
    removeShiftType,
    renameShift,
    updateShiftTime,
    updateShiftDayTime,
    addTeamRole,
    removeTeamRole,
    updateCoverage,
    applyDayCoverageToAllDays,
    updateOperatingHours,
    applyHoursPreset,
    toggleOperatingDay,
    discard,
  };
};

export const WorkspaceDetailsFields = ({ f }) => (
  <>
    <InputField label="Organization Name" name="businessName" value={f.form.businessName} onChange={(value) => f.updateForm('businessName', value)} />
    <InputField label="Location Name" name="locationName" value={f.form.locationName} onChange={(value) => f.updateForm('locationName', value)} />
  </>
);

export const ShiftTypesFields = ({ f }) => (
  <>
    <div className="settings__shift-list">
      {activeShifts(f.form.shiftDefs).map((shiftDef) => {
        const label = shiftDef.name.trim() || 'this';
        const nameError = shiftNameError(f.form.shiftDefs, shiftDef);

        return (
          <div key={shiftDef.id} className="settings__shift-row">
            <div className="settings__shift-row-head">
              <input
                type="text"
                className="settings__shift-name"
                aria-label="Shift name"
                aria-invalid={Boolean(nameError)}
                value={shiftDef.name}
                onChange={(event) => f.renameShift(shiftDef.id, event.target.value)}
              />
              <button
                type="button"
                className="settings__shift-remove"
                onClick={() => f.removeShiftType(shiftDef.id)}
                disabled={activeShifts(f.form.shiftDefs).length <= 1}
                aria-label={`Remove ${label} shift type`}
              >
                <i className="fas fa-xmark" aria-hidden="true" />
              </button>
            </div>
            {nameError && <p className="settings__field-warning">{nameError}</p>}

            <div className="settings__shift-row-times">
              <div className="settings__shift-time">
                <label htmlFor={`${shiftDef.id}-shift-start`}>Start</label>
                <input
                  id={`${shiftDef.id}-shift-start`}
                  type="time"
                  min="00:00"
                  max="23:59"
                  value={shiftDef.start ?? ''}
                  onChange={(event) => f.updateShiftTime(shiftDef.id, 'start', event.target.value)}
                />
              </div>
              <div className="settings__shift-time">
                <label htmlFor={`${shiftDef.id}-shift-end`}>End (optional)</label>
                <input
                  id={`${shiftDef.id}-shift-end`}
                  type="time"
                  min="00:00"
                  max="23:59"
                  value={shiftDef.end ?? ''}
                  onChange={(event) => f.updateShiftTime(shiftDef.id, 'end', event.target.value)}
                />
              </div>
            </div>

            <details className="settings__shift-days">
              <summary>Vary by day</summary>
              <p className="settings__shift-days-hint">
                Starts from the times above — change only the days that differ.
              </p>
              <div className="settings__shift-days-grid">
                {getWeekDays(f.form.weekStartsOn).map((day) => {
                  const dayTimes = shiftDef.byDay?.[day] ?? { start: shiftDef.start ?? '', end: shiftDef.end ?? '' };

                  return (
                    <div key={day} className="settings__shift-days-row">
                      <strong>{day.slice(0, 3)}</strong>
                      <input
                        type="time"
                        min="00:00"
                        max="23:59"
                        aria-label={`${label} ${day} start time`}
                        value={dayTimes.start ?? ''}
                        onChange={(event) => f.updateShiftDayTime(shiftDef.id, day, 'start', event.target.value)}
                      />
                      <input
                        type="time"
                        min="00:00"
                        max="23:59"
                        aria-label={`${label} ${day} end time (optional)`}
                        value={dayTimes.end ?? ''}
                        onChange={(event) => f.updateShiftDayTime(shiftDef.id, day, 'end', event.target.value)}
                      />
                    </div>
                  );
                })}
              </div>
            </details>
          </div>
        );
      })}
    </div>
    <div className="settings__inline-form">
      <InputField label="Add Shift Type" name="newShiftType" value={f.newShiftType} onChange={f.setNewShiftType} placeholder="Ex. Prep" />
      <Button type="button" className="settings__inline-button button-outline" onClick={f.addShiftType}>
        <span className="settings__action-icon" aria-hidden="true">
          <i className="fas fa-plus" />
        </span>
        Add Shift
      </Button>
    </div>
  </>
);

export const TeamRolesFields = ({ f }) => (
  <>
    <div className="settings__token-row settings__token-row--stacked">
      {f.form.teamRoles.map((role) => {
        const locked = f.form.teamRoles.length <= 1 || f.rolesInUse.has(role);

        return (
          <span key={role} className={`settings__token ${locked ? 'settings__token--base' : ''}`.trim()}>
            <span>{role}</span>
            <button
              type="button"
              onClick={() => f.removeTeamRole(role)}
              disabled={locked}
              title={f.rolesInUse.has(role) ? 'Assigned to an active team member' : undefined}
              aria-label={`Remove ${role} team role`}
            >
              <i className="fas fa-xmark" aria-hidden="true" />
            </button>
          </span>
        );
      })}
    </div>
    <div className="settings__inline-form">
      <InputField label="Add Role" name="newTeamRole" value={f.newTeamRole} onChange={f.setNewTeamRole} placeholder="Ex. Dishwasher" />
      <Button type="button" className="settings__inline-button button-outline" onClick={f.addTeamRole}>
        <span className="settings__action-icon" aria-hidden="true">
          <i className="fas fa-plus" />
        </span>
        Add Role
      </Button>
    </div>
  </>
);

export const CoverageTargetsFields = ({ f }) => {
  const [picked, setPicked] = useState(null);
  const openDays = DAYS.filter((day) => f.form.operatingHours?.[day]?.isOpen);
  // Start on the first open day's first shift so the editor is never empty.
  const shiftIds = getShiftTypes(f.form);
  const selected = picked && openDays.includes(picked.day) && shiftIds.includes(picked.shift)
    ? picked
    : (openDays.length && shiftIds.length ? { day: openDays[0], shift: shiftIds[0] } : null);

  return (
    <>
      <CoverageHeatmap
        settings={f.form}
        shiftTypes={shiftIds}
        roles={f.form.teamRoles}
        operatingHours={f.form.operatingHours}
        coverage={f.form.roleCoverage}
        selected={selected}
        onSelect={setPicked}
        onChange={f.updateCoverage}
        onApplyDayToAll={f.applyDayCoverageToAllDays}
      />

      <p className="coverage-heatmap__totals">
        Per week: {f.form.teamRoles.map((role) => `${role} ${f.coverageTotalFor(role)}`).join(' · ')}
      </p>
    </>
  );
};

export const SchedulingWeekFields = ({ f }) => (
  <>
    <label className="settings__field-label" htmlFor="week-starts-on">Week Starts On</label>
    <select
      id="week-starts-on"
      className="settings__select"
      value={f.form.weekStartsOn ?? ''}
      onChange={(event) => f.updateForm('weekStartsOn', event.target.value)}
    >
      <option value="">Select week start</option>
      {DAYS.map((day) => (
        <option key={day} value={day}>{day}</option>
      ))}
    </select>
    {f.schedulingDirty && !f.form.weekStartsOn && (
      <p className="settings__field-warning">Select a day to save this change.</p>
    )}
    <div className="settings__week-preview" aria-label="Scheduling week preview">
      <div className="settings__week-preview-item">
        <span>Week start</span>
        <strong>{f.form.weekStartsOn || 'Not set'}</strong>
      </div>
      <div className="settings__week-preview-item">
        <span>Week end</span>
        <strong>{f.derivedWeekEnd || 'Not set'}</strong>
      </div>
    </div>
  </>
);

export const BusinessHoursFields = ({ f }) => (
  <>
    <div className="settings__hours-presets">
      <span className="settings__field-label">Quick fill</span>
      <div className="settings__hours-preset-buttons">
        <button type="button" className="button-outline" onClick={() => f.applyHoursPreset('weekdays')}>
          Weekdays 9–5
        </button>
        <button type="button" className="button-outline" onClick={() => f.applyHoursPreset('everyday')}>
          Every day 9–5
        </button>
        <button type="button" className="button-outline" onClick={() => f.applyHoursPreset('closed')}>
          All closed
        </button>
      </div>
    </div>
    <div className="settings__hours-table" aria-label="Business hours table">
      {getWeekDays(f.form.weekStartsOn).map((day) => (
        <DayHoursRow
          key={day}
          day={day}
          hours={f.form.operatingHours[day]}
          onChangeTime={(field, value) => f.updateOperatingHours(day, field, value)}
          onToggle={() => f.toggleOperatingDay(day)}
        />
      ))}
    </div>
  </>
);
