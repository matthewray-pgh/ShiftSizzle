-- 0014: how many shifts each person has at the organisation's OTHER
-- locations in a given week, so a weekly limit can be checked across every
-- location.
--
-- A manager may only read the schedules of their own locations (see the
-- schedule_records_select policy in 0011), so this runs as security
-- definer and returns only (employee_id, shift_count): never which
-- location, day or shift.
--
-- Drafts and published weeks both count. Locations can start their weeks on
-- different days, so each assigned shift is placed on its real date (the
-- record's start date plus the weekday offset) and counted when that date
-- falls between p_week_start and p_week_end. Archived locations are left
-- out.

create or replace function other_location_shift_counts(
  p_location_id uuid,
  p_week_start date,
  p_week_end date
)
returns table (employee_id uuid, shift_count integer) as $$
declare
  caller record;
begin
  select * into caller from current_membership();

  if caller.account_role is null or caller.account_role not in ('owner', 'manager') then
    raise exception 'Only owners and managers can see shift counts';
  end if;

  if not exists (select 1 from locations where id = p_location_id and org_id = caller.org_id) then
    raise exception 'Location not found';
  end if;

  if p_week_start is null or p_week_end is null or p_week_end < p_week_start or p_week_end - p_week_start > 13 then
    raise exception 'Give a week of at most two weeks';
  end if;

  return query
  select person.key::uuid as employee_id, count(*)::integer as shift_count
  from schedule_records r
  join locations l on l.id = r.location_id and not l.is_archived
  cross join lateral jsonb_each(case when jsonb_typeof(r.assignments) = 'object' then r.assignments else '{}'::jsonb end) person
  cross join lateral jsonb_each(case when jsonb_typeof(person.value) = 'object' then person.value else '{}'::jsonb end) by_day
  cross join lateral jsonb_array_elements_text(case when jsonb_typeof(by_day.value) = 'array' then by_day.value else '[]'::jsonb end) shift
  where r.org_id = caller.org_id
    and r.location_id <> p_location_id
    and r.start_date <= p_week_end
    and r.start_date + 6 >= p_week_start
    and person.key ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and array_position(array['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'], by_day.key) is not null
    and r.start_date + (
      (array_position(array['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'], by_day.key) - 1
        - extract(dow from r.start_date)::integer + 7) % 7
    ) between p_week_start and p_week_end
  group by person.key;
end;
$$ language plpgsql stable security definer set search_path = public;

revoke execute on function other_location_shift_counts(uuid, date, date) from public, anon;
grant execute on function other_location_shift_counts(uuid, date, date) to authenticated;
