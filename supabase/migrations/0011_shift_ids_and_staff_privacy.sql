-- Two changes, run together because the app that ships with them needs both.
--
-- 1. Shifts get ids. Until now a shift's name was its identity: the key in
--    locations.shift_times and role_coverage, employee_availability, the
--    requirements and assignments of schedule_records, and call_outs.shift.
--    Renaming a shift would have broken all of them. Shifts now live in
--    locations.shift_defs as
--      [{ "id", "name", "start", "end", "byDay"? }]
--    where start/end are "HH:MM" or "" (the end time is optional) and the
--    optional byDay holds per-day times that differ from the usual ones:
--      { "Saturday": { "start": "17:00", "end": "" } }
--    Every key above is rewritten from the name to the id.
--
--    A name gets the same id everywhere in one business, including at every
--    location: availability belongs to the person, not the location, so one
--    availability list serves every location the person works at. The id is
--    derived from (org, name), which makes it the same in every table without
--    a lookup table. Shifts added after this get random ids from the app.
--
--    shift_types and shift_times stay (unused) until 0012 removes them, so
--    this migration can be checked on a test project before anything is
--    dropped.
--
-- 2. Staff privacy.
--    - Staff read only published schedules, never drafts.
--    - Staff no longer read coworkers' employee rows (phone, email, title,
--      weekly limit). They read employee_directory instead: name, roles,
--      status and location only.
--    - Staff read only their own availability.
--    Owners and managers keep what they had.

-- ---------------------------------------------------------------------------
-- 1. Shift ids
-- ---------------------------------------------------------------------------

-- Temporary helpers, dropped at the end of this section.

create function _mig_shift_id(p_org uuid, p_name text) returns text
language sql immutable as $$
  select 'sh_' || left(md5(p_org::text || ':' || btrim(p_name)), 12)
$$;

-- { "<name>": v } -> { "<id>": v }
create function _mig_rekey(p_org uuid, p_obj jsonb) returns jsonb
language sql immutable as $$
  select case when jsonb_typeof(p_obj) = 'object'
    then coalesce((select jsonb_object_agg(_mig_shift_id(p_org, e.key), e.value) from jsonb_each(p_obj) e), '{}'::jsonb)
    else p_obj end
$$;

-- [ "<name>", ... ] -> [ "<id>", ... ], order kept
create function _mig_ids(p_org uuid, p_arr jsonb) returns jsonb
language sql immutable as $$
  select case when jsonb_typeof(p_arr) = 'array'
    then coalesce(
      (select jsonb_agg(to_jsonb(_mig_shift_id(p_org, e.value)) order by e.ord)
       from jsonb_array_elements_text(p_arr) with ordinality e(value, ord)),
      '[]'::jsonb)
    else p_arr end
$$;

-- { k: { "<name>": v } } -> { k: { "<id>": v } }   (requirements: by day)
create function _mig_rekey_each(p_org uuid, p_obj jsonb) returns jsonb
language sql immutable as $$
  select case when jsonb_typeof(p_obj) = 'object'
    then coalesce((select jsonb_object_agg(e.key, _mig_rekey(p_org, e.value)) from jsonb_each(p_obj) e), '{}'::jsonb)
    else p_obj end
$$;

-- { role: { day: { "<name>": n } } }   (role_coverage)
create function _mig_coverage(p_org uuid, p_obj jsonb) returns jsonb
language sql immutable as $$
  select case when jsonb_typeof(p_obj) = 'object'
    then coalesce((select jsonb_object_agg(e.key, _mig_rekey_each(p_org, e.value)) from jsonb_each(p_obj) e), '{}'::jsonb)
    else p_obj end
$$;

-- { k: [ "<name>", ... ] }   (availability: by day)
create function _mig_ids_each(p_org uuid, p_obj jsonb) returns jsonb
language sql immutable as $$
  select case when jsonb_typeof(p_obj) = 'object'
    then coalesce((select jsonb_object_agg(e.key, _mig_ids(p_org, e.value)) from jsonb_each(p_obj) e), '{}'::jsonb)
    else p_obj end
$$;

-- { employee_id: { day: [ "<name>", ... ] } }   (assignments)
create function _mig_assignments(p_org uuid, p_obj jsonb) returns jsonb
language sql immutable as $$
  select case when jsonb_typeof(p_obj) = 'object'
    then coalesce((select jsonb_object_agg(e.key, _mig_ids_each(p_org, e.value)) from jsonb_each(p_obj) e), '{}'::jsonb)
    else p_obj end
$$;

-- One shift_defs entry from a name and the location's old shift_times.
-- Old shape: { "<name>": { startTime, endTime, byDay?: { day: { startTime, endTime } } } }
create function _mig_shift_def(p_org uuid, p_name text, p_times jsonb) returns jsonb
language plpgsql immutable as $$
declare
  entry jsonb := case when jsonb_typeof(p_times) = 'object' then p_times -> p_name end;
  by_day jsonb;
begin
  if jsonb_typeof(entry) is distinct from 'object' then
    entry := '{}'::jsonb;
  end if;

  select jsonb_object_agg(d.key, jsonb_build_object(
           'start', coalesce(d.value ->> 'startTime', ''),
           'end', coalesce(d.value ->> 'endTime', '')))
  into by_day
  from jsonb_each(case when jsonb_typeof(entry -> 'byDay') = 'object' then entry -> 'byDay' else '{}'::jsonb end) d
  where jsonb_typeof(d.value) = 'object'
    and (coalesce(d.value ->> 'startTime', '') <> '' or coalesce(d.value ->> 'endTime', '') <> '');

  return jsonb_build_object(
    'id', _mig_shift_id(p_org, p_name),
    'name', btrim(p_name),
    'start', coalesce(entry ->> 'startTime', ''),
    'end', coalesce(entry ->> 'endTime', '')
  ) || case when by_day is null then '{}'::jsonb else jsonb_build_object('byDay', by_day) end;
end;
$$;

alter table locations add column shift_defs jsonb;

-- An empty shift_types list meant "Open, Mid, Close" to the app, so it
-- does here too.
update locations l
set shift_defs = coalesce((
  select jsonb_agg(_mig_shift_def(l.org_id, t.name, l.shift_times) order by t.ord)
  from (
    select distinct on (btrim(u.name)) u.name, u.ord
    from unnest(coalesce(nullif(l.shift_types, '{}'), array['Open','Mid','Close'])) with ordinality u(name, ord)
    where btrim(coalesce(u.name, '')) <> ''
    order by btrim(u.name), u.ord
  ) t
), '[]'::jsonb);

update locations set role_coverage = _mig_coverage(org_id, role_coverage);
-- Legacy copy on organizations (unused since 0007); rewritten so it never
-- holds a mix of names and ids.
update organizations set role_coverage = _mig_coverage(id, role_coverage);
update employee_availability set availability = _mig_ids_each(org_id, availability);
update schedule_records
set requirements = _mig_rekey_each(org_id, requirements),
    assignments = _mig_assignments(org_id, assignments);
update call_outs set shift = _mig_shift_id(org_id, shift);

-- New locations start with Open, Mid and Close and no times.
alter table locations
  alter column shift_defs set default '[
    {"id": "sh_open", "name": "Open", "start": "", "end": ""},
    {"id": "sh_mid", "name": "Mid", "start": "", "end": ""},
    {"id": "sh_close", "name": "Close", "start": "", "end": ""}
  ]'::jsonb,
  alter column shift_defs set not null;

alter table locations add constraint locations_shift_defs_is_array check (jsonb_typeof(shift_defs) = 'array');

drop function _mig_shift_def(uuid, text, jsonb);
drop function _mig_assignments(uuid, jsonb);
drop function _mig_ids_each(uuid, jsonb);
drop function _mig_coverage(uuid, jsonb);
drop function _mig_rekey_each(uuid, jsonb);
drop function _mig_ids(uuid, jsonb);
drop function _mig_rekey(uuid, jsonb);
drop function _mig_shift_id(uuid, text);

-- create_location(): copy shift_defs instead of shift_types/shift_times, so
-- it keeps working once 0012 removes those columns. Otherwise as in 0010.
create or replace function create_location(
  p_org_id uuid,
  p_name text,
  p_copy_settings_from uuid default null
)
returns uuid as $$
declare
  new_location_id uuid;
  source record;
  caller record;
begin
  select * into caller from current_membership();

  if caller.account_role is distinct from 'owner' then
    raise exception 'Only an owner can create a location';
  end if;

  if p_org_id is distinct from caller.org_id then
    raise exception 'Cannot create a location outside your organization';
  end if;

  select * into source from locations where id = p_copy_settings_from and org_id = p_org_id;

  insert into locations (org_id, name, shift_defs, team_roles, week_starts_on, operating_hours, role_coverage)
  values (
    p_org_id,
    p_name,
    coalesce(source.shift_defs, '[
      {"id": "sh_open", "name": "Open", "start": "", "end": ""},
      {"id": "sh_mid", "name": "Mid", "start": "", "end": ""},
      {"id": "sh_close", "name": "Close", "start": "", "end": ""}
    ]'::jsonb),
    coalesce(source.team_roles, array['Manager','Server','Host','Bartender','Cook']),
    coalesce(source.week_starts_on, ''),
    coalesce(source.operating_hours, '{}'::jsonb),
    coalesce(source.role_coverage, '{}'::jsonb)
  )
  returning id into new_location_id;

  return new_location_id;
end;
$$ language plpgsql security definer set search_path = public;

-- ---------------------------------------------------------------------------
-- 2. Staff privacy
-- ---------------------------------------------------------------------------

-- schedule_records: staff see published weeks only. Owners see everything;
-- managers see every row at the locations they manage (as before).
drop policy if exists schedule_records_select on schedule_records;

create policy schedule_records_select on schedule_records for select
  using (
    org_id = (select org_id from current_membership())
    and (
      (select account_role from current_membership()) = 'owner'
      or location_id in (select current_membership_locations())
      or (status = 'published' and location_id in (select current_employee_locations()))
    )
  );

-- employees: the full row (phone, email, title, weekly limit) is for owners,
-- managers, and the person themselves. The two clauses after the self
-- clause are 0007's, kept for managers only.
drop policy if exists employees_select on employees;

create policy employees_select on employees for select
  using (
    org_id = (select org_id from current_membership())
    and (
      (select account_role from current_membership()) = 'owner'
      or location_id in (select current_membership_locations())
      or id = (select employee_id from current_membership())
      or (
        (select account_role from current_membership()) = 'manager'
        and (
          location_id in (select current_employee_locations())
          or id in (select employee_id from employee_location_access where location_id in (select current_employee_locations()))
        )
      )
    )
  );

-- employee_directory: who works here, without contact details. Everyone a
-- member could see under 0007's employees_select, limited to these columns.
--
-- This view deliberately runs with its owner's rights (no security_invoker),
-- because the employees policy above now hides coworkers from staff. So it
-- must do its own scoping: the where clause limits it to the caller's own
-- business and locations, and a caller with no active membership gets no
-- rows. security_barrier stops a caller's own functions in a where clause
-- from seeing rows before that filter runs.
create view employee_directory with (security_barrier = true) as
  select e.id, e.org_id, e.location_id, e.name, e.roles, e.status
  from employees e
  where e.org_id = (select org_id from current_membership())
    and (
      (select account_role from current_membership()) = 'owner'
      or e.location_id in (select current_membership_locations())
      or e.location_id in (select current_employee_locations())
      or e.id in (
        select ela.employee_id from employee_location_access ela
        where ela.location_id in (select current_employee_locations())
      )
    );

revoke all on employee_directory from public, anon;
grant select on employee_directory to authenticated, service_role;

-- employee_availability: staff read only their own; owners and managers
-- read everyone's, as before.
drop policy if exists employee_availability_select on employee_availability;

create policy employee_availability_select on employee_availability for select
  using (
    org_id = (select org_id from current_membership())
    and (
      (select account_role from current_membership()) in ('owner','manager')
      or employee_id = (select employee_id from current_membership())
    )
  );
