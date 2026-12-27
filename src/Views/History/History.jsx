import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { Button, ContentPanel, StatusBadge } from '../../Components';
import {
  coverageStatus,
  getLocationSchedules,
  getShiftName,
  getWeekTotals,
  useAppState,
} from '../../state/AppState';
import { useAuth } from '../../state/AuthState';

import './History.scss';

// This page is the read-only archive of what's been scheduled — one row per
// week, newest first. Building and fixing schedules lives in the builder
// (/schedule/build); the live coverage/gap analytics live there and on the
// Dashboard, so they're intentionally not repeated here.

const STATUS_PILLS = [
  { value: 'all', label: 'All' },
  { value: 'published', label: 'Published' },
  { value: 'draft', label: 'In progress' },
];

const formatTimestamp = (value) => new Date(value).toLocaleString([], {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const readParam = (key, fallback = '') => {
  if (typeof window === 'undefined') {
    return fallback;
  }

  return new URLSearchParams(window.location.search).get(key) ?? fallback;
};

export const History = () => {
  const { state } = useAppState();
  const { employees, settings } = state;
  const { membership } = useAuth();
  const navigate = useNavigate();
  const canManage = membership?.accountRole === 'owner' || membership?.accountRole === 'manager';

  const [selectedWeek, setSelectedWeek] = useState(() => readParam('week'));
  const [statusFilter, setStatusFilter] = useState(() => {
    const value = readParam('status', 'all');
    return STATUS_PILLS.some((pill) => pill.value === value) ? value : 'all';
  });

  // Every saved/published record at this location, grouped into weeks.
  // The numbers come from getWeekTotals, the same function Home and the
  // builder use, so a week shows the same totals everywhere. Past weeks are
  // counted as they were saved; this week and later from today's setup.
  const weeks = useMemo(() => {
    const byWeek = new Map();

    getLocationSchedules(state).forEach((record) => {
      if (!byWeek.has(record.startDate)) {
        byWeek.set(record.startDate, {
          startDate: record.startDate,
          endDate: record.endDate,
          weekLabel: record.weekLabel || `${record.startDate} - ${record.endDate}`,
          notes: '',
          notesAt: 0,
          lastActivity: 0,
          records: [],
        });
      }

      const week = byWeek.get(record.startDate);
      const timestamp = Math.max(
        record.publishedAt ? new Date(record.publishedAt).getTime() : 0,
        record.savedAt ? new Date(record.savedAt).getTime() : 0,
      );

      week.lastActivity = Math.max(week.lastActivity, timestamp);

      if ((record.notes ?? '').trim() && timestamp >= week.notesAt) {
        week.notes = record.notes.trim();
        week.notesAt = timestamp;
      }

      week.records.push(record);
    });

    return [...byWeek.values()]
      .map((week) => {
        const totals = getWeekTotals(state, week.startDate);
        const roles = [...week.records]
          .sort((a, b) => a.role.localeCompare(b.role))
          .map((record) => ({
            record,
            role: record.role,
            status: record.status,
            filled: totals.byRole[record.role]?.filled ?? 0,
            required: totals.byRole[record.role]?.needed ?? 0,
          }));

        return {
          ...week,
          totals,
          roles,
          filled: totals.filled,
          required: totals.needed,
          spots: totals.spots,
          status: roles.length && roles.every((entry) => entry.status === 'published') ? 'published' : 'draft',
        };
      })
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }, [state]);

  const filteredWeeks = statusFilter === 'all'
    ? weeks
    : weeks.filter((week) => week.status === statusFilter);

  const selectedWeekObj = selectedWeek
    ? weeks.find((week) => week.startDate === selectedWeek) ?? null
    : null;

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const params = new URLSearchParams(window.location.search);
    ['role', 'schedule', 'range', 'start', 'end'].forEach((key) => params.delete(key));

    if (statusFilter !== 'all') {
      params.set('status', statusFilter);
    } else {
      params.delete('status');
    }

    if (selectedWeek) {
      params.set('week', selectedWeek);
    } else {
      params.delete('week');
    }

    const search = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`);
  }, [statusFilter, selectedWeek]);

  useEffect(() => {
    if (selectedWeek && !weeks.some((week) => week.startDate === selectedWeek)) {
      setSelectedWeek('');
    }
  }, [weeks, selectedWeek]);

  const openBuilder = (query = '') => navigate(`/schedule/build${query ? `?${query}` : ''}`);

  if (!weeks.length) {
    return (
      <div className="history">
        <div className="history__page-intro">
          <p>Every week you&apos;ve saved or published shows up here.</p>
        </div>
        <ContentPanel className="history__empty-state history__empty-state--onboarding">
          <span className="history__eyebrow">Start your schedule</span>
          <p>You haven&apos;t saved or published any schedules yet.</p>
          {canManage && (
            <div className="history__empty-state-actions">
              <Button type="button" className="history__primary-action" onClick={() => openBuilder()}>
                <span className="history__action-icon" aria-hidden="true">
                  <i className="fas fa-plus" />
                </span>
                New schedule
              </Button>
            </div>
          )}
        </ContentPanel>
      </div>
    );
  }

  if (!selectedWeekObj) {
    return (
      <div className="history" key="list">
        <div className="history__page-intro">
          <p>Every week you&apos;ve saved or published, newest first.</p>
        </div>
        <ContentPanel>
          <div className="history__list-head">
            <div className="history__pills" role="tablist" aria-label="Filter schedules by status">
              {STATUS_PILLS.map((pill) => (
                <button
                  key={pill.value}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === pill.value}
                  className={`history__pill ${statusFilter === pill.value ? 'is-active' : ''}`.trim()}
                  onClick={() => setStatusFilter(pill.value)}
                >
                  {pill.label}
                </button>
              ))}
            </div>
            {canManage && (
              <Button
                type="button"
                className="history__primary-action history__new-schedule-action"
                onClick={() => openBuilder()}
              >
                <span className="history__action-icon" aria-hidden="true">
                  <i className="fas fa-plus" />
                </span>
                New schedule
              </Button>
            )}
          </div>

          {filteredWeeks.length === 0 ? (
            <p className="history__empty-filtered">
              {statusFilter === 'published' ? 'No published schedules yet.' : 'Nothing in progress right now.'}
            </p>
          ) : (
            <ul className="history__weeks" aria-label="Schedule list">
              {filteredWeeks.map((week) => (
                <li key={week.startDate}>
                  <button type="button" className="history__week" onClick={() => setSelectedWeek(week.startDate)}>
                    <div className="history__week-top">
                      <strong>{week.weekLabel}</strong>
                      <StatusBadge status={week.status} />
                    </div>
                    <div className="history__week-meta">
                      <span>{`${week.filled} of ${week.required} shifts filled${week.spots > 0 ? ` · ${week.spots} ${week.spots === 1 ? 'spot' : 'spots'} left` : ''}`}</span>
                      {week.lastActivity > 0 && <span>{formatTimestamp(week.lastActivity)}</span>}
                    </div>
                    <div className="history__week-roles">
                      {week.roles.map((entry) => (
                        <span key={entry.role} className="history__role-chip">
                          {entry.role} {entry.filled}/{entry.required}
                        </span>
                      ))}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </ContentPanel>
      </div>
    );
  }

  const week = selectedWeekObj;
  const employeesById = Object.fromEntries(employees.map((employee) => [employee.id, employee]));
  const days = week.totals.byDay.map((entry) => entry.day);

  const rows = [];
  week.roles.forEach(({ record, role }) => {
    const assignments = record.assignments ?? {};

    Object.keys(assignments).forEach((employeeId) => {
      const byDay = Object.fromEntries(days.map((day) => [day, assignments[employeeId]?.[day] ?? []]));
      const total = days.reduce((count, day) => count + byDay[day].length, 0);

      if (total === 0) {
        return;
      }

      rows.push({
        key: `${role}-${employeeId}`,
        name: employeesById[employeeId]?.name ?? 'Former team member',
        role,
        byDay,
        total,
      });
    });
  });
  rows.sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));

  const dayCoverage = week.totals.byDay.map((entry) => ({
    day: entry.day,
    required: entry.needed,
    assigned: entry.filled,
    status: coverageStatus(entry.filled, entry.needed),
  }));

  return (
    <div className="history" key={week.startDate}>
      <ContentPanel>
        <div className="history__page-header">
          <div className="history__page-copy">
            <h2>{week.weekLabel}</h2>
            <p className="history__subhead">
              {`${week.filled} of ${week.required} shifts filled${week.spots > 0 ? ` · ${week.spots} ${week.spots === 1 ? 'spot' : 'spots'} left` : ''}`}
            </p>
            {week.lastActivity > 0 && (
              <p className="history__publish-meta">
                {week.status === 'published' ? 'Published' : 'Last saved'} {formatTimestamp(week.lastActivity)}
              </p>
            )}
          </div>
          <StatusBadge status={week.status} />
        </div>

        <section className="history__published-note" aria-label="Notes panel">
          <div>
            <h3>Notes</h3>
            <p>{week.notes || 'No notes were recorded for this week.'}</p>
          </div>
          <div className="history__detail-actions">
            <button type="button" className="button-outline" onClick={() => setSelectedWeek('')}>
              Back to all schedules
            </button>
            {canManage && (
              <button
                type="button"
                className="button"
                onClick={() => openBuilder(`weekStart=${encodeURIComponent(week.startDate)}`)}
              >
                Edit in builder
              </button>
            )}
          </div>
        </section>
      </ContentPanel>

      <ContentPanel>
        <h3 className="history__section-title">Who worked</h3>
        {rows.length === 0 ? (
          <p>No one was assigned for this week.</p>
        ) : (
          <div className="history__assignment-shell">
            <table className="history__assignment-table">
              <thead>
                <tr>
                  <th>Team member</th>
                  <th>Total</th>
                  {days.map((day) => (
                    <th key={day}>{day.slice(0, 3)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key}>
                    <td className="history__employee-cell">
                      <strong>{row.name}</strong>
                      <span className="history__role-tag">{row.role}</span>
                    </td>
                    <td><span className="history__total-chip">{row.total}</span></td>
                    {days.map((day) => (
                      <td key={day}>
                        {row.byDay[day].length ? (
                          <div className="history__assignment-chip-row">
                            {row.byDay[day].map((shift) => (
                              <span key={shift} className="history__assignment-chip">{getShiftName(settings, shift)}</span>
                            ))}
                          </div>
                        ) : (
                          <span className="history__off-chip">Off</span>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ContentPanel>

      <ContentPanel>
        <h3 className="history__section-title">Coverage by day</h3>
        <div className="history__day-strip" aria-label="Coverage by day">
          {dayCoverage.map((entry) => (
            <span key={entry.day} className={`history__day-chip is-${entry.status}`}>
              <strong>{entry.day.slice(0, 3)}</strong>
              {entry.assigned}/{entry.required}
            </span>
          ))}
        </div>
      </ContentPanel>
    </div>
  );
};
