-- 0013: a per-location "usual shifts per person per week".
--
-- Setup uses it to estimate how many people a location needs, and as the
-- starting weekly limit for people added there. Each person's own limit
-- (employees.shifts_per_week) is unchanged and still wins.

alter table locations
  add column usual_shifts_per_week integer not null default 5;

alter table locations
  add constraint locations_usual_shifts_per_week_range
  check (usual_shifts_per_week between 1 and 7);

-- create_location(): as in 0011, plus copying usual_shifts_per_week from the
-- source location (5 when there is none).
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

  insert into locations (org_id, name, shift_defs, team_roles, week_starts_on, operating_hours, role_coverage, usual_shifts_per_week)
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
    coalesce(source.role_coverage, '{}'::jsonb),
    coalesce(source.usual_shifts_per_week, 5)
  )
  returning id into new_location_id;

  return new_location_id;
end;
$$ language plpgsql security definer set search_path = public;
