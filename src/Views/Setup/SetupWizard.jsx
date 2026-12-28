import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { BottomSheet, Button, Card, SegmentedSwitch, ToggleChip } from '../../Components';
import {
  DAYS,
  MAX_SHIFTS,
  buildShiftDefs,
  formatShiftTimeRange,
  getCurrentWeekStartDate,
  getLocationEmployees,
  getOrgShiftDefs,
  getActiveShiftDefs,
  getAllShiftDefs,
  getShiftDefs,
  getTeamRoles,
  getUsualShiftsPerWeek,
  getWeekDays,
  normalizeShiftDefs,
  DEFAULT_SHIFT_DEFS,
  useAppState,
} from '../../state/AppState';
import { useAuth } from '../../state/AuthState';
import {
  SETUP_TEMPLATES,
  addPerson,
  describeBreakdown,
  estimatePeopleNeeded,
  getSetupTemplate,
  removePerson,
  settingsFromTemplate,
  teamCapacity,
  totalPeople,
  weeklyShiftCount,
} from '../../state/setupTemplates';
import { getWeekFill, readSetupProgress, writeSetupProgress } from '../../state/setupProgress';
import { AI_UNAVAILABLE, requestAiSetup } from '../../state/aiAssist';
import { supabase } from '../../lib/supabaseClient';
import { Stepper } from './Stepper';

import './SetupWizard.scss';

// Four steps — Business, Hours, Shifts, Team — then "Your first draft is
// ready". Full-screen (the shell's header and tab bar come back after).
//
// The step lives in the URL (?step=hours), so the browser's Back button
// walks back through the steps and, from the first one, leaves to wherever
// setup was opened from. Each Continue saves its step straight away, and
// "Save and exit" saves the step on screen, so leaving at any point keeps
// everything done so far. Where to resume is remembered on this device
// (see setupProgress.js).
//
// Run again on a business that's already set up (from More), nothing is
// replaced without asking first: a different business type, removing a
// shift that's in use, and redrafting a week that already has a schedule
// each open a confirmation.

const WIZARD_STEPS = ['business', 'hours', 'shifts', 'team'];
const MONDAY_FIRST = [...DAYS.slice(1), DAYS[0]];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const KEEP_CURRENT = 'keep';
const SOMETHING_ELSE = 'ai';

// ---- small helpers ----

const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// "11:00" -> "11:00 AM", "22:30" -> "10:30 PM".
const formatClock = (value = '') => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(`${value}`.trim());
  if (!match) return '';
  const hours = Number(match[1]);
  const suffix = hours >= 12 ? 'PM' : 'AM';
  const twelve = hours % 12 === 0 ? 12 : hours % 12;
  return `${twelve}:${match[2]} ${suffix}`;
};

const describeHours = (entry) => {
  if (!entry?.isOpen) return 'Closed';
  const open = formatClock(entry.openTime);
  const close = formatClock(entry.closeTime);
  return open && close ? `${open} – ${close}` : 'Open (times not set)';
};

const describeDays = (days) => {
  if (days.length === 1) return days[0];
  if (days.length === 2) return `${days[0]} and ${days[1]}`;
  return `${days[0]} to ${days[days.length - 1]}`;
};

// Runs of days with the same hours, in week order. A day in `separate`
// always gets its own row.
const groupHours = (operatingHours = {}, separate = new Set(), weekStartsOn = 'Monday') => {
  const groups = [];
  getWeekDays(weekStartsOn).forEach((day) => {
    const entry = operatingHours[day] ?? { isOpen: false, openTime: '', closeTime: '' };
    const last = groups[groups.length - 1];
    const canJoin = last
      && !separate.has(day)
      && !separate.has(last.days[last.days.length - 1])
      && sameJson(
        { isOpen: last.entry.isOpen, openTime: last.entry.isOpen ? last.entry.openTime : '', closeTime: last.entry.isOpen ? last.entry.closeTime : '' },
        { isOpen: entry.isOpen, openTime: entry.isOpen ? entry.openTime : '', closeTime: entry.isOpen ? entry.closeTime : '' },
      );
    if (canJoin) last.days.push(day);
    else groups.push({ days: [day], entry });
  });
  return groups;
};


// True once a location has anything set up beyond the brand-new defaults.
const hasExistingSetup = (settings) => {
  const defs = normalizeShiftDefs(settings.shiftDefs);
  const untouchedShifts = defs.length === DEFAULT_SHIFT_DEFS.length
    && defs.every((def, index) => def.id === DEFAULT_SHIFT_DEFS[index].id && def.name === DEFAULT_SHIFT_DEFS[index].name);
  const anyOpen = DAYS.some((day) => settings.operatingHours?.[day]?.isOpen);
  const anyNeeded = weeklyShiftCount(settings.roleCoverage, settings.operatingHours) > 0;
  return !untouchedShifts || anyOpen || anyNeeded;
};

// Shift ids that saved schedules or call-outs still use.
const shiftIdsInUse = (state) => {
  const ids = new Set();
  (state.schedules ?? []).forEach((record) => {
    Object.values(record.assignments ?? {}).forEach((days) =>
      Object.values(days ?? {}).forEach((shiftIds) => (shiftIds ?? []).forEach((id) => ids.add(id))));
    Object.values(record.requirements ?? {}).forEach((byShift) =>
      Object.entries(byShift ?? {}).forEach(([id, count]) => { if (Number(count) > 0) ids.add(id); }));
  });
  (state.callOuts ?? []).forEach((callOut) => callOut.shift && ids.add(callOut.shift));
  return ids;
};

const firstName = (user, linkedEmployee) =>
  user?.user_metadata?.first_name || linkedEmployee?.name?.split(/\s+/)[0] || '';

// ---- the wizard ----

export const SetupWizard = () => {
  const { state, dispatch } = useAppState();
  const { user, membership } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { settings } = state;
  const orgId = membership?.orgId;
  const locationId = state.currentLocationId;
  const fromMore = searchParams.get('from') === 'more';
  const exitTo = fromMore ? '/more' : '/';

  const [progress, setProgress] = useState(() => readSetupProgress(orgId, locationId));
  // Set once "Draft my first week" has run in this visit, so the draft
  // screen can't be reached by URL before there's a draft.
  const [drafted, setDrafted] = useState(false);
  const saveCurrentRef = useRef(() => {});

  const setupExists = hasExistingSetup(settings);
  const canPassBusiness = Boolean(progress.appliedTemplateId) || setupExists;
  const allowedSteps = useMemo(() => {
    const steps = ['business'];
    if (canPassBusiness) steps.push('hours', 'shifts', 'team');
    if (drafted || progress.step === 'done') steps.push('done');
    return steps;
  }, [canPassBusiness, drafted, progress.step]);

  const requested = searchParams.get('step');
  const resumeStep = (() => {
    if (fromMore || progress.finished) return 'business';
    return progress.step && allowedSteps.includes(progress.step) ? progress.step : 'business';
  })();
  const step = requested && allowedSteps.includes(requested) ? requested : resumeStep;

  const stepUrl = (target) => `/setup?step=${target}${fromMore ? '&from=more' : ''}`;

  // Keep the URL and the remembered step in line with what's on screen.
  useEffect(() => {
    if (requested !== step) {
      navigate(stepUrl(step), { replace: true });
    }
    if (progress.step !== step) {
      setProgress(writeSetupProgress(orgId, locationId, { step }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, requested]);

  // Land at the top of each step, with focus on its heading.
  const headingRef = useRef(null);
  const firstRenderRef = useRef(true);
  useEffect(() => {
    if (firstRenderRef.current) {
      firstRenderRef.current = false;
      return;
    }
    headingRef.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }, [step]);

  const goTo = (target) => navigate(stepUrl(target));
  const stepIndex = WIZARD_STEPS.indexOf(step);
  const goBack = () => goTo(WIZARD_STEPS[Math.max(0, stepIndex - 1)]);
  const saveAndExit = () => {
    saveCurrentRef.current?.();
    navigate(exitTo);
  };
  const rememberTemplate = (appliedTemplateId) => setProgress(writeSetupProgress(orgId, locationId, { appliedTemplateId }));
  const registerSave = (fn) => { saveCurrentRef.current = fn; };

  const selectCurrentWeek = (weekStartsOn) => {
    const currentWeek = getCurrentWeekStartDate(weekStartsOn || 'Monday');
    if (currentWeek) dispatch({ type: 'SELECT_WEEK', payload: { startDate: currentWeek } });
  };

  const common = { state, settings, dispatch, headingRef, registerSave, goTo, selectCurrentWeek };

  return (
    <div className="setup">
      {step !== 'done' && (
        <header className="setup__top">
          <div className="setup__top-row">
            {stepIndex > 0 ? (
              <button type="button" className="setup__back" aria-label="Back" onClick={goBack}>
                <i className="fas fa-chevron-left" aria-hidden="true" />
              </button>
            ) : <span className="setup__back-spacer" aria-hidden="true" />}
            <p className="setup__step-count">Step {stepIndex + 1} of {WIZARD_STEPS.length}</p>
            <button type="button" className="setup__exit" onClick={saveAndExit}>Save and exit</button>
          </div>
          <ol className="setup__progress" aria-label="Setup progress">
            {WIZARD_STEPS.map((entry, index) => (
              <li key={entry} className={index <= stepIndex ? 'is-done' : ''}>
                <span className="setup__sr">{`Step ${index + 1}${index === stepIndex ? ', current' : ''}`}</span>
              </li>
            ))}
          </ol>
        </header>
      )}

      {step === 'business' && (
        <BusinessStep
          {...common}
          user={user}
          membership={membership}
          setupExists={setupExists}
          appliedTemplateId={progress.appliedTemplateId}
          rememberTemplate={rememberTemplate}
        />
      )}
      {step === 'hours' && <HoursStep {...common} appliedTemplateId={progress.appliedTemplateId} />}
      {step === 'shifts' && <ShiftsStep {...common} />}
      {step === 'team' && (
        <TeamStep
          {...common}
          onDrafted={() => { setDrafted(true); goTo('done'); }}
          onImport={() => { saveCurrentRef.current?.(); navigate('/team'); }}
        />
      )}
      {step === 'done' && (
        <DraftReady
          {...common}
          onAddPeople={() => goTo('team')}
          onFinish={() => {
            setProgress(writeSetupProgress(orgId, locationId, { finished: true }));
            navigate(exitTo);
          }}
        />
      )}
    </div>
  );
};

const StepHeading = ({ headingRef, children }) => (
  <h1 ref={headingRef} tabIndex={-1} className="setup__title">{children}</h1>
);

const BottomBar = ({ children }) => <div className="setup__bottom">{children}</div>;

// ---- Step 1: Business ----

const BusinessStep = ({ state, settings, dispatch, headingRef, registerSave, goTo, selectCurrentWeek, user, membership, setupExists, appliedTemplateId, rememberTemplate }) => {
  const linkedEmployee = state.employees.find((employee) => employee.id === membership?.employeeId);
  const [name, setName] = useState(() => firstName(user, linkedEmployee));
  const [businessName, setBusinessName] = useState(settings.businessName === 'ShiftSizzle' ? '' : settings.businessName ?? '');
  const [choice, setChoice] = useState(() => appliedTemplateId && appliedTemplateId !== SOMETHING_ELSE
    ? appliedTemplateId
    : setupExists ? KEEP_CURRENT : '');
  const [description, setDescription] = useState('');
  const [aiAvailable, setAiAvailable] = useState(true);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState('');
  const [pending, setPending] = useState(null); // { payload, label, removed, templateId }

  const saveNames = () => {
    const trimmedBusiness = businessName.trim();
    if (trimmedBusiness && trimmedBusiness !== settings.businessName) {
      dispatch({ type: 'UPDATE_SETTINGS', payload: { businessName: trimmedBusiness } });
    }
    const trimmedName = name.trim();
    if (trimmedName && trimmedName !== (user?.user_metadata?.first_name ?? '')) {
      supabase.auth.updateUser({ data: { first_name: trimmedName } });
    }
  };
  registerSave(saveNames);

  const apply = ({ payload, templateId }) => {
    dispatch({ type: 'UPDATE_SETTINGS', payload });
    selectCurrentWeek(payload.weekStartsOn);
    rememberTemplate(templateId);
    setPending(null);
    goTo('hours');
  };

  // A setup only replaces what's there after the owner agrees to it.
  const offer = (candidate) => {
    if (!setupExists) {
      apply(candidate);
      return;
    }
    const kept = new Set(getActiveShiftDefs(candidate.payload.shiftDefs).map((def) => def.name));
    const removed = getShiftDefs(settings).map((def) => def.name).filter((shiftName) => !kept.has(shiftName));
    setPending({ ...candidate, removed });
  };

  const onContinue = async () => {
    saveNames();

    if (choice === KEEP_CURRENT || (choice && choice === appliedTemplateId)) {
      // Nothing new chosen: keep everything, including any edits.
      goTo('hours');
      return;
    }

    const orgShiftDefs = getOrgShiftDefs(state);

    if (choice === SOMETHING_ELSE) {
      const text = description.trim();
      if (text.length < 8) {
        setAiError('Add a sentence or two about your business first.');
        return;
      }
      setAiBusy(true);
      setAiError('');
      const result = await requestAiSetup(supabase, text, settings, { orgShiftDefs });
      setAiBusy(false);
      if (result.error === AI_UNAVAILABLE) {
        setAiAvailable(false);
        setChoice(setupExists ? KEEP_CURRENT : '');
        return;
      }
      if (result.error) {
        setAiError(result.error);
        return;
      }
      offer({ payload: result.payload, label: 'the drafted', templateId: SOMETHING_ELSE });
      return;
    }

    const payload = settingsFromTemplate(choice, {
      currentSettings: settings,
      weekStartsOn: settings.weekStartsOn || 'Monday',
      orgShiftDefs,
    });
    if (payload) offer({ payload, label: getSetupTemplate(choice).label, templateId: choice });
  };

  const options = [
    ...(setupExists ? [{ id: KEEP_CURRENT, label: 'Keep my current setup', description: 'Review your hours, shifts and team' }] : []),
    ...SETUP_TEMPLATES.map(({ id, label, description: text }) => ({ id, label, description: text })),
    ...(aiAvailable ? [{ id: SOMETHING_ELSE, label: 'Something else', description: 'Describe it and we draft a setup' }] : []),
  ];

  return (
    <>
      <section className="setup__body">
        <StepHeading headingRef={headingRef}>Let's set up your week</StepHeading>
        <p className="setup__lead">Four short steps. You can change everything later.</p>

        <label className="setup__label" htmlFor="setup-first-name">Your first name</label>
        <input id="setup-first-name" className="setup__input" value={name} onChange={(event) => setName(event.target.value)} autoComplete="given-name" />

        <label className="setup__label" htmlFor="setup-business-name">Business name</label>
        <input id="setup-business-name" className="setup__input" value={businessName} onChange={(event) => setBusinessName(event.target.value)} autoComplete="organization" />

        <div className="setup__types" role="radiogroup" aria-label="What kind of business is it?">
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={choice === option.id}
              className={`setup__type ${choice === option.id ? 'is-selected' : ''}`.trim()}
              onClick={() => { setChoice(option.id); setAiError(''); }}
            >
              <strong>{option.label}</strong>
              <span>{option.description}</span>
            </button>
          ))}
        </div>

        {!aiAvailable && (
          <p className="setup__note">Describing your business isn't available right now. Pick the closest type above, then change anything that's off.</p>
        )}

        {choice === SOMETHING_ELSE && (
          <div className="setup__describe">
            <label className="setup__label" htmlFor="setup-describe">Tell us about your business</label>
            <textarea
              id="setup-describe"
              className="setup__input setup__textarea"
              rows={3}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="For example: a bakery, open 6am to 3pm Tuesday to Sunday. Two bakers in the morning and one person at the counter."
            />
          </div>
        )}
        {aiError && <p className="setup__error" role="alert">{aiError}</p>}
      </section>

      <BottomBar>
        <Button type="button" className="setup__primary" onClick={onContinue} disabled={!choice || !businessName.trim() || aiBusy}>
          {aiBusy ? 'Drafting your setup…' : 'Continue'}
        </Button>
      </BottomBar>

      <BottomSheet
        open={Boolean(pending)}
        onClose={() => setPending(null)}
        title={pending?.templateId === SOMETHING_ELSE ? 'Use the drafted setup?' : `Use the ${pending?.label} setup?`}
        subtitle="This replaces your hours, shifts and people needed. Your team and saved schedules stay as they are."
        footer={(
          <>
            <button type="button" className="button-outline setup__half" onClick={() => setPending(null)}>Keep my setup</button>
            <Button type="button" className="setup__half" onClick={() => apply(pending)}>Replace it</Button>
          </>
        )}
      >
        {pending?.removed?.length > 0 && (
          <p className="setup__note">
            {pending.removed.length === 1 ? 'This shift would be removed: ' : 'These shifts would be removed: '}
            <strong>{pending.removed.join(', ')}</strong>. Past schedules still show them.
          </p>
        )}
      </BottomSheet>
    </>
  );
};

// ---- Step 2: Hours ----

const HoursStep = ({ settings, dispatch, headingRef, registerSave, goTo, selectCurrentWeek, appliedTemplateId }) => {
  const [hours, setHours] = useState(() => Object.fromEntries(DAYS.map((day) => [day, { isOpen: false, openTime: '', closeTime: '', ...(settings.operatingHours?.[day] ?? {}) }])));
  const [weekStartsOn, setWeekStartsOn] = useState(settings.weekStartsOn || 'Monday');
  const [separate, setSeparate] = useState(() => new Set());
  const [editing, setEditing] = useState(null); // { days, entry }
  const [choosingDay, setChoosingDay] = useState(false);

  const groups = groupHours(hours, separate, weekStartsOn);
  const openCount = DAYS.filter((day) => hours[day]?.isOpen).length;
  const template = getSetupTemplate(appliedTemplateId);

  const save = () => {
    const payload = {};
    if (!sameJson(hours, settings.operatingHours)) {
      payload.operatingHours = hours;
      // A day that has just opened gets the same people needed as the
      // first day that was already open, so it isn't left at zero.
      const reference = DAYS.find((day) => settings.operatingHours?.[day]?.isOpen);
      const opened = DAYS.filter((day) => hours[day]?.isOpen && !settings.operatingHours?.[day]?.isOpen);
      if (reference && opened.length) {
        payload.roleCoverage = Object.fromEntries(Object.entries(settings.roleCoverage ?? {}).map(([role, byDay]) => [
          role,
          { ...byDay, ...Object.fromEntries(opened.map((day) => [day, { ...(byDay?.[reference] ?? {}) }])) },
        ]));
      }
    }
    if (weekStartsOn !== settings.weekStartsOn) payload.weekStartsOn = weekStartsOn;
    if (Object.keys(payload).length) {
      dispatch({ type: 'UPDATE_SETTINGS', payload });
      selectCurrentWeek(weekStartsOn);
    }
  };
  registerSave(save);

  const saveEdit = (entry) => {
    setHours((current) => ({ ...current, ...Object.fromEntries(editing.days.map((day) => [day, { ...entry }])) }));
    if (editing.days.length === 1) setSeparate((current) => new Set([...current, editing.days[0]]));
    setEditing(null);
  };

  return (
    <>
      <section className="setup__body">
        <StepHeading headingRef={headingRef}>When are you open?</StepHeading>
        <p className="setup__lead">
          {template
            ? `We filled in typical hours for a ${template.label.toLowerCase()}. Tap Edit to change a row.`
            : 'These are your business hours. Tap Edit to change a row.'}
        </p>

        <div className="setup__stack">
          {groups.map((group) => (
            <div key={group.days.join('-')} className="setup__hours-row">
              <div>
                <p className="setup__hours-days">{describeDays(group.days)}</p>
                <p className="setup__hours-time">{describeHours(group.entry)}</p>
              </div>
              <button
                type="button"
                className="setup__text-button"
                aria-label={`Edit ${describeDays(group.days)}`}
                onClick={() => setEditing({ days: group.days, entry: group.entry })}
              >
                Edit
              </button>
            </div>
          ))}
          <button type="button" className="setup__dashed" onClick={() => setChoosingDay(true)}>Set a day separately</button>
        </div>

        <label className="setup__label" htmlFor="setup-week-start">Schedule week starts on</label>
        <select id="setup-week-start" className="setup__input" value={weekStartsOn} onChange={(event) => setWeekStartsOn(event.target.value)}>
          {MONDAY_FIRST.map((day) => <option key={day} value={day}>{day}</option>)}
        </select>

        {openCount === 0 && <p className="setup__error" role="alert">Open at least one day to make a schedule.</p>}
      </section>

      <BottomBar>
        <Button type="button" className="setup__primary" disabled={openCount === 0} onClick={() => { save(); goTo('shifts'); }}>
          These hours look right
        </Button>
      </BottomBar>

      {editing && <HoursEditor key={editing.days.join('-')} editing={editing} onSave={saveEdit} onClose={() => setEditing(null)} />}

      <BottomSheet open={choosingDay} onClose={() => setChoosingDay(false)} title="Set a day separately" subtitle="Pick the day with different hours.">
        <Card flush>
          {getWeekDays(weekStartsOn).map((day) => (
            <button
              key={day}
              type="button"
              className="setup__day-option"
              onClick={() => { setChoosingDay(false); setEditing({ days: [day], entry: hours[day] }); }}
            >
              <span>{day}</span>
              <span className="setup__muted">{describeHours(hours[day])}</span>
            </button>
          ))}
        </Card>
      </BottomSheet>
    </>
  );
};

const HoursEditor = ({ editing, onSave, onClose }) => {
  const [entry, setEntry] = useState(() => ({
    isOpen: Boolean(editing.entry?.isOpen),
    openTime: editing.entry?.openTime || '09:00',
    closeTime: editing.entry?.closeTime || '17:00',
  }));
  const label = describeDays(editing.days);

  return (
    <BottomSheet
      open
      onClose={onClose}
      title={label}
      footer={<Button type="button" className="setup__primary" onClick={() => onSave(entry.isOpen ? entry : { isOpen: false, openTime: '', closeTime: '' })}>Save</Button>}
    >
      <SegmentedSwitch
        label={`Is the business open on ${label}?`}
        options={[{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }]}
        value={entry.isOpen ? 'open' : 'closed'}
        onChange={(value) => setEntry((current) => ({ ...current, isOpen: value === 'open' }))}
      />
      {entry.isOpen && (
        <div className="setup__time-pair">
          <label className="setup__label">
            Opens
            <input type="time" className="setup__input" value={entry.openTime} onChange={(event) => setEntry((current) => ({ ...current, openTime: event.target.value }))} />
          </label>
          <label className="setup__label">
            Closes
            <input type="time" className="setup__input" value={entry.closeTime} onChange={(event) => setEntry((current) => ({ ...current, closeTime: event.target.value }))} />
          </label>
        </div>
      )}
    </BottomSheet>
  );
};

// ---- Step 3: Shifts ----

// One row per shift: its people needed per role, taken from the first open
// day. `varies` is true when other open days differ; those keep their own
// numbers unless the owner changes this shift here.
const rowsFromSettings = (settings, roles) => {
  const openDays = DAYS.filter((day) => settings.operatingHours?.[day]?.isOpen);
  const reference = openDays[0];
  return getShiftDefs(settings).map((def) => {
    const counts = Object.fromEntries(roles.map((role) => [role, Number(settings.roleCoverage?.[role]?.[reference]?.[def.id]) || 0]));
    const varies = openDays.some((day) => roles.some((role) => (Number(settings.roleCoverage?.[role]?.[day]?.[def.id]) || 0) !== counts[role]));
    return { key: def.id, id: def.id, name: def.name, start: def.start, end: def.end, byDay: def.byDay, counts, varies, changed: false };
  });
};

let newRowKey = 0;

const ShiftsStep = ({ state, settings, dispatch, headingRef, registerSave, goTo }) => {
  const roles = getTeamRoles(settings, state.employees);
  const [rows, setRows] = useState(() => rowsFromSettings(settings, roles));
  const [usual, setUsual] = useState(() => getUsualShiftsPerWeek(settings));
  const [timeFor, setTimeFor] = useState(null); // row key
  const [byRoleOpen, setByRoleOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(null); // row
  // A blank name is only flagged once Continue is pressed, or once a shift
  // that had a name is cleared, so a just-added row isn't an error.
  const [tried, setTried] = useState(false);
  const listRef = useRef(null);
  const inUse = useMemo(() => shiftIdsInUse(state), [state]);
  const openDays = DAYS.filter((day) => settings.operatingHours?.[day]?.isOpen);

  const names = rows.map((row) => row.name.trim());
  const blank = names.some((entry) => !entry);
  const duplicate = names.some((entry, index) => entry && names.findIndex((other) => other.toLowerCase() === entry.toLowerCase()) !== index);
  const valid = rows.length > 0 && !blank && !duplicate;
  const showBlank = blank && (tried || rows.some((row) => row.id && !row.name.trim()));
  const weekly = rows.reduce((sum, row) => sum + (row.changed || !row.varies
    ? totalPeople(row.counts) * openDays.length
    : weeklyShiftCount(settings.roleCoverage, settings.operatingHours, [row.id])), 0);
  const needed = estimatePeopleNeeded(weekly, usual);

  const updateRow = (key, patch) => setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const setCounts = (key, counts) => updateRow(key, { counts, changed: true });

  const save = () => {
    if (!valid) return false;
    // Shifts left out are kept, marked removed (see buildShiftDefs); the
    // first rows.length entries are the rows, in order.
    const shiftDefs = buildShiftDefs(
      rows.map((row) => ({ id: row.id, name: row.name.trim(), start: row.start ?? '', end: row.end ?? '', ...(row.byDay ? { byDay: row.byDay } : {}) })),
      settings.shiftDefs,
      getOrgShiftDefs(state),
    );
    const roleCoverage = Object.fromEntries(roles.map((role) => [role, Object.fromEntries(DAYS.map((day) => [
      day,
      Object.fromEntries(shiftDefs.slice(0, rows.length).map((def, index) => {
        const row = rows[index];
        const value = row.changed || !row.varies
          ? (settings.operatingHours?.[day]?.isOpen ? row.counts[role] ?? 0 : 0)
          : Number(settings.roleCoverage?.[role]?.[day]?.[row.id]) || 0;
        return [def.id, value];
      })),
    ]))]));
    const payload = {};
    if (!sameJson(shiftDefs, getAllShiftDefs(settings))) payload.shiftDefs = shiftDefs;
    if (!sameJson(roleCoverage, Object.fromEntries(roles.map((role) => [role, Object.fromEntries(DAYS.map((day) => [day, Object.fromEntries(getShiftDefs(settings).map((def) => [def.id, Number(settings.roleCoverage?.[role]?.[day]?.[def.id]) || 0]))]))])))) {
      payload.roleCoverage = roleCoverage;
    }
    if (usual !== getUsualShiftsPerWeek(settings)) payload.usualShiftsPerWeek = usual;
    if (Object.keys(payload).length) dispatch({ type: 'UPDATE_SETTINGS', payload });
    return true;
  };
  registerSave(save);

  const onContinue = () => {
    if (save()) {
      goTo('team');
      return;
    }
    setTried(true);
    const inputs = [...(listRef.current?.querySelectorAll('.setup__shift-name') ?? [])];
    const firstBad = inputs.find((input, index) => {
      const value = input.value.trim().toLowerCase();
      return !value || names.findIndex((other) => other.toLowerCase() === value) !== index;
    });
    firstBad?.focus();
  };

  const removeRow = (row) => {
    if (row.id && inUse.has(row.id)) {
      setConfirmRemove(row);
      return;
    }
    setRows((current) => current.filter((entry) => entry.key !== row.key));
  };

  const addRow = () => {
    newRowKey += 1;
    setRows((current) => [...current, { key: `new-${newRowKey}`, id: '', name: '', start: '', end: '', counts: {}, varies: false, changed: true }]);
  };

  const timeRow = rows.find((row) => row.key === timeFor);

  return (
    <>
      <section className="setup__body">
        <StepHeading headingRef={headingRef}>Name your shifts</StepHeading>
        <p className="setup__lead">Use your team's words, then set how many people each shift needs.</p>

        <div className="setup__stack" ref={listRef}>
          {rows.map((row, index) => {
            const label = row.name.trim() || `Shift ${index + 1}`;
            const total = totalPeople(row.counts);
            const breakdown = describeBreakdown(row.counts, roles);
            return (
              <div key={row.key} className="setup__shift">
                <div className="setup__shift-top">
                  <input
                    className="setup__input setup__shift-name"
                    aria-label={`Name of shift ${index + 1}`}
                    aria-invalid={(showBlank && !row.name.trim()) || undefined}
                    value={row.name}
                    placeholder="Shift name"
                    onChange={(event) => updateRow(row.key, { name: event.target.value })}
                  />
                  <button type="button" className="setup__icon-button" aria-label={`Remove ${label}`} disabled={rows.length === 1} onClick={() => removeRow(row)}>
                    <i className="fas fa-xmark" aria-hidden="true" />
                  </button>
                </div>
                <div className="setup__shift-bottom">
                  <button type="button" className="setup__chip-button" aria-label={`${label} starts at ${formatShiftTimeRange({ startTime: row.start }) || 'no time set'}. Change`} onClick={() => setTimeFor(row.key)}>
                    {formatShiftTimeRange({ startTime: row.start }) || 'Start time'}
                  </button>
                  <Stepper
                    label={`People needed for ${label}`}
                    decreaseLabel={`One fewer person for ${label}`}
                    increaseLabel={`One more person for ${label}`}
                    value={total}
                    onChange={(next) => setCounts(row.key, next > total ? addPerson(row.counts, roles) : removePerson(row.counts, roles))}
                  />
                </div>
                <p className="setup__muted setup__small">
                  {breakdown ? `People needed: ${breakdown}` : 'Nobody needed yet'}
                  {row.varies && !row.changed ? ' · different on some days. Changing it sets every open day.' : ''}
                </p>
              </div>
            );
          })}
          {rows.length < MAX_SHIFTS ? (
            <button type="button" className="setup__dashed" onClick={addRow}>+ Add a shift</button>
          ) : (
            <p className="setup__muted setup__small">You can have up to {MAX_SHIFTS} shifts.</p>
          )}
        </div>

        {showBlank && <p className="setup__error" role="alert">Give every shift a name.</p>}
        {duplicate && <p className="setup__error" role="alert">Two shifts can't have the same name.</p>}

        <div className="setup__estimate">
          <p><strong>{weekly} {weekly === 1 ? 'shift' : 'shifts'} a week.</strong> At</p>
          <Stepper
            size="sm"
            label="Usual shifts per person per week"
            decreaseLabel="Fewer usual shifts per person"
            increaseLabel="More usual shifts per person"
            min={1}
            max={7}
            value={usual}
            onChange={setUsual}
          />
          <p>shifts each, you'll need about <strong>{needed} {needed === 1 ? 'person' : 'people'}</strong>.</p>
        </div>

        <button type="button" className="setup__link" onClick={() => setByRoleOpen(true)}>Set different numbers by role</button>
      </section>

      <BottomBar>
        <Button type="button" className="setup__primary" onClick={onContinue}>Continue</Button>
      </BottomBar>

      {timeRow && (
        <StartTimeSheet
          key={timeRow.key}
          row={timeRow}
          onClose={() => setTimeFor(null)}
          onSave={(start) => { updateRow(timeRow.key, { start }); setTimeFor(null); }}
        />
      )}

      <BottomSheet open={byRoleOpen} onClose={() => setByRoleOpen(false)} title="People needed by role" subtitle="The same on every open day.">
        {rows.map((row, index) => (
          <Card key={row.key} title={row.name.trim() || `Shift ${index + 1}`}>
            {roles.map((role) => (
              <div key={role} className="setup__role-row">
                <span>{role}</span>
                <Stepper
                  label={`${role} on ${row.name.trim() || `shift ${index + 1}`}`}
                  value={Number(row.counts[role]) || 0}
                  onChange={(value) => setCounts(row.key, { ...row.counts, [role]: value })}
                />
              </div>
            ))}
          </Card>
        ))}
      </BottomSheet>

      <BottomSheet
        open={Boolean(confirmRemove)}
        onClose={() => setConfirmRemove(null)}
        title={`Remove ${confirmRemove?.name}?`}
        subtitle="It's on saved schedules. Past weeks still show it, but it won't be on new ones."
        footer={(
          <>
            <button type="button" className="button-outline setup__half" onClick={() => setConfirmRemove(null)}>Keep it</button>
            <Button type="button" className="setup__half" onClick={() => { setRows((current) => current.filter((entry) => entry.key !== confirmRemove.key)); setConfirmRemove(null); }}>Remove</Button>
          </>
        )}
      />
    </>
  );
};

const StartTimeSheet = ({ row, onSave, onClose }) => {
  const [start, setStart] = useState(row.start || '');
  return (
    <BottomSheet
      open
      onClose={onClose}
      title={`When does ${row.name.trim() || 'this shift'} start?`}
      footer={<Button type="button" className="setup__primary" onClick={() => onSave(start)}>Save</Button>}
    >
      <label className="setup__label">
        Start time
        <input type="time" className="setup__input" value={start} onChange={(event) => setStart(event.target.value)} />
      </label>
    </BottomSheet>
  );
};

// ---- Step 4: Team ----

const describeLimit = (count) => (count === 0 ? 'not scheduled yet' : `${count} ${count === 1 ? 'shift' : 'shifts'} a week`);

const TeamStep = ({ state, settings, dispatch, headingRef, registerSave, selectCurrentWeek, onDrafted, onImport }) => {
  const roles = getTeamRoles(settings, state.employees);
  const usual = getUsualShiftsPerWeek(settings);
  const weekly = weeklyShiftCount(settings.roleCoverage, settings.operatingHours, getShiftDefs(settings).map((def) => def.id));
  const people = getLocationEmployees(state).filter((employee) => employee.status !== 'archived');
  const busiestRole = roles.reduce((best, role) => {
    const demand = weeklyShiftCount({ [role]: settings.roleCoverage?.[role] ?? {} }, settings.operatingHours);
    return best === null || demand > best.demand ? { role, demand } : best;
  }, null)?.role ?? roles[0];

  const [role, setRole] = useState(busiestRole);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [limit, setLimit] = useState(usual);
  const [addedHere, setAddedHere] = useState(() => new Set());
  const [editingId, setEditingId] = useState(null);
  const [replacePrompt, setReplacePrompt] = useState(false);

  const emailValid = !email.trim() || EMAIL_PATTERN.test(email.trim());
  const capacity = teamCapacity(people);

  // Adds whoever is typed in. Used by Add and by every way of leaving the
  // step, so a typed name is never lost. A bad email is left out rather
  // than losing the name.
  const addTyped = () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const id = crypto.randomUUID();
    dispatch({
      type: 'UPSERT_EMPLOYEE',
      payload: {
        id,
        name: trimmed,
        title: '',
        roles: role ? [role] : [],
        contact: '',
        email: EMAIL_PATTERN.test(email.trim()) ? email.trim() : '',
        shiftsPerWeek: limit,
        status: 'active',
      },
    });
    setAddedHere((current) => new Set([...current, id]));
    setName('');
    setEmail('');
    setLimit(usual);
  };
  registerSave(addTyped);

  const startOfWeek = getCurrentWeekStartDate(settings.weekStartsOn || 'Monday');
  const existingWeek = (state.schedules ?? []).filter((record) => record.startDate === startOfWeek
    && Object.values(record.assignments ?? {}).some((days) => Object.values(days ?? {}).some((shifts) => (shifts ?? []).length > 0)));
  const weekPublished = existingWeek.some((record) => record.status === 'published');

  const draft = ({ replace }) => {
    selectCurrentWeek(settings.weekStartsOn);
    if (replace) {
      roles.forEach((entry) => dispatch({ type: 'AUTO_BUILD_SCHEDULE', payload: { role: entry } }));
    }
    setReplacePrompt(false);
    onDrafted();
  };

  const onDraft = () => {
    addTyped();
    if (existingWeek.length > 0) {
      setReplacePrompt(true);
      return;
    }
    draft({ replace: true });
  };

  const editing = people.find((person) => person.id === editingId);

  return (
    <>
      <section className="setup__body">
        <StepHeading headingRef={headingRef}>Who's on your team?</StepHeading>
        <p className="setup__lead">Add a name for each person. An email lets you invite them later to see their shifts.</p>

        <div className="setup__chips" role="group" aria-label="Role for the next person">
          {roles.map((entry) => (
            <ToggleChip key={entry} pressed={role === entry} onChange={() => setRole(entry)}>{entry}</ToggleChip>
          ))}
        </div>

        <label className="setup__label" htmlFor="setup-person-name">Name</label>
        <input id="setup-person-name" className="setup__input" value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" />

        <label className="setup__label" htmlFor="setup-person-email">Email (optional)</label>
        <input id="setup-person-email" type="email" className="setup__input" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="off" />
        {!emailValid && <p className="setup__error">That email doesn't look right.</p>}

        <div className="setup__limit-row">
          <span className="setup__label" id="setup-person-limit">Shifts per week</span>
          <Stepper label="Shifts per week for this person" min={0} max={7} value={limit} onChange={setLimit} />
        </div>
        <p className="setup__muted setup__small">{limit === 0 ? 'They won’t be put on the schedule yet.' : `Starts at ${usual}, your usual number.`}</p>

        <button type="button" className="setup__add" onClick={addTyped} disabled={!name.trim() || !emailValid}>
          Add {name.trim() || 'person'}
        </button>

        <Card title={`${people.length} ${people.length === 1 ? 'person' : 'people'} added`} flush>
          {people.length === 0 ? (
            <p className="setup__empty">Nobody yet. You can add people later too.</p>
          ) : people.map((person) => (
            <button key={person.id} type="button" className="setup__person" onClick={() => setEditingId(person.id)}>
              <span className="setup__person-name">{person.name}</span>
              <span className="setup__muted setup__small">
                {[(person.roles ?? [])[0], describeLimit(Number(person.shiftsPerWeek) || 0)].filter(Boolean).join(' · ')}
              </span>
            </button>
          ))}
        </Card>

        <p className="setup__capacity" aria-live="polite">
          {people.length} {people.length === 1 ? 'person' : 'people'} added.{' '}
          {weekly > 0 && (capacity >= weekly
            ? `Together they can cover about all ${weekly} of your shifts.`
            : `Together they can cover about ${capacity} of your ${weekly} shifts.`)}
        </p>
        <p className="setup__muted setup__small">Each person sets which days they can work when they sign in.</p>

        <button type="button" className="setup__link" onClick={() => { addTyped(); onImport(); }}>Import a list or scan instead</button>
      </section>

      <BottomBar>
        <Button type="button" className="setup__primary" onClick={onDraft}>Draft my first week</Button>
      </BottomBar>

      {editing && (
        <PersonSheet
          key={editing.id}
          person={editing}
          canRemove={addedHere.has(editing.id)}
          onClose={() => setEditingId(null)}
          onSave={(shiftsPerWeek) => { dispatch({ type: 'UPSERT_EMPLOYEE', payload: { ...editing, shiftsPerWeek } }); setEditingId(null); }}
          onRemove={() => { dispatch({ type: 'ARCHIVE_EMPLOYEE', payload: editing.id }); setEditingId(null); }}
        />
      )}

      <BottomSheet
        open={replacePrompt}
        onClose={() => setReplacePrompt(false)}
        title="This week already has a schedule"
        subtitle={weekPublished
          ? 'A new draft replaces who is on it. Your team stops seeing this week until you publish it again.'
          : 'A new draft replaces who is on it.'}
        footer={(
          <>
            <button type="button" className="button-outline setup__half" onClick={() => draft({ replace: false })}>Leave it as it is</button>
            <Button type="button" className="setup__half" onClick={() => draft({ replace: true })}>Replace it</Button>
          </>
        )}
      />
    </>
  );
};

const PersonSheet = ({ person, canRemove, onClose, onSave, onRemove }) => {
  const [limit, setLimit] = useState(Number(person.shiftsPerWeek) || 0);
  return (
    <BottomSheet
      open
      onClose={onClose}
      title={person.name}
      subtitle={(person.roles ?? []).join(' · ') || undefined}
      footer={(
        <>
          {canRemove && <button type="button" className="button-outline setup__half" onClick={onRemove}>Remove</button>}
          <Button type="button" className={canRemove ? 'setup__half' : 'setup__primary'} onClick={() => onSave(limit)}>Save</Button>
        </>
      )}
    >
      <div className="setup__limit-row">
        <span className="setup__label">Shifts per week</span>
        <Stepper label={`Shifts per week for ${person.name}`} min={0} max={7} value={limit} onChange={setLimit} />
      </div>
      <p className="setup__muted setup__small">{limit === 0 ? 'Not scheduled yet.' : describeLimit(limit)}</p>
      {!canRemove && <p className="setup__muted setup__small">To remove someone already on your team, use the Team page.</p>}
    </BottomSheet>
  );
};

// ---- Your first draft is ready ----

const DraftReady = ({ state, settings, headingRef, onAddPeople, onFinish }) => {
  const days = getWeekDays(settings.weekStartsOn);
  const fill = getWeekFill(state.schedule, settings.operatingHours, days);
  const people = getLocationEmployees(state).filter((employee) => employee.status !== 'archived');
  const spots = fill.required - fill.filled;

  let summary = `${fill.filled} of ${fill.required} shifts are filled.`;
  if (fill.required > 0 && spots === 0) summary += ' Every shift has someone.';
  else if (people.length === 0) summary += ` Nobody is on the team yet, so all ${spots} spots are still to fill.`;
  else if (spots > 0) summary += ` ${spots} ${spots === 1 ? 'spot is' : 'spots are'} still to fill. Add more people, or fill them yourself in the schedule.`;

  return (
    <>
      <section className="setup__body">
        <StepHeading headingRef={headingRef}>Your first draft is ready</StepHeading>
        <p className="setup__lead">{summary}</p>

        <Card>
          <p className="setup__card-title">Shifts filled each day</p>
          <ul className="setup__bars">
            {fill.byDay.map((entry) => (
              <li key={entry.day}>
                <span className="setup__bar-day">{entry.day.slice(0, 3)}</span>
                <span className="setup__bar-track" aria-hidden="true">
                  <span className="setup__bar-fill" style={{ width: `${entry.required ? (entry.filled / entry.required) * 100 : 0}%` }} />
                </span>
                <span className="setup__bar-count" aria-label={`${entry.day}: ${entry.filled} of ${entry.required} filled`}>{entry.filled}/{entry.required}</span>
              </li>
            ))}
          </ul>
        </Card>

        <p className="setup__muted">Nothing is sent to your team until you publish.</p>
      </section>

      <BottomBar>
        <Button type="button" className="setup__primary" onClick={onAddPeople}>Add more people</Button>
        <button type="button" className="button-outline setup__primary" onClick={onFinish}>Continue with this draft</button>
      </BottomBar>
    </>
  );
};
