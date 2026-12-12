-- MG Express driver-number sign-in (additive only).
--
-- * Stable, unique two-digit driver numbers 30-99, kept in a registry so a
--   number is never handed out twice or silently recycled.
-- * 32 is reserved for Andre Villa's driver account. It is assigned during
--   backfill only when exactly one approved driver account carries that exact
--   name; otherwise it stays reserved until staff assign it explicitly, and
--   drivers whose names resemble that name are held out of auto-numbering.
-- * Persistent per-IP and per-account sign-in throttling with escalating
--   lockouts, used only by the server-side driver-login endpoint.
--
-- Nothing here changes existing tables, columns, policies, passwords, auth
-- settings or the dispatch sign-in.

-- ---------------------------------------------------------------------------
-- Driver number registry
-- ---------------------------------------------------------------------------
create table if not exists public.driver_number_registry (
  driver_number smallint primary key
    check (driver_number between 30 and 99),
  driver_id uuid references public.drivers (id) on delete restrict,
  state text not null
    check (state in ('reserved', 'assigned', 'retired')),
  reserved_for text,
  note text,
  assigned_at timestamptz,
  retired_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint driver_number_registry_assigned_has_driver
    check (state <> 'assigned' or driver_id is not null),
  constraint driver_number_registry_reserved_has_no_driver
    check (state <> 'reserved' or driver_id is null)
);

comment on table public.driver_number_registry is
  'Driver sign-in numbers (30-99). Numbers are never reused: retired rows stay forever. Staff read via staff_driver_numbers(); writes only through security-definer functions.';

-- One active number per driver.
create unique index if not exists driver_number_registry_one_active_per_driver
  on public.driver_number_registry (driver_id)
  where state = 'assigned';

create index if not exists driver_number_registry_driver_id_idx
  on public.driver_number_registry (driver_id);

-- Drivers held back from automatic numbering because they might be the
-- account number 32 is reserved for. Staff resolve a hold by assigning a
-- number explicitly (32 if confirmed, otherwise the next free number).
create table if not exists public.driver_number_holds (
  driver_id uuid primary key references public.drivers (id) on delete cascade,
  reason text not null,
  created_at timestamptz not null default now()
);

alter table public.driver_number_holds enable row level security;
revoke all on table public.driver_number_holds from public, anon, authenticated;

alter table public.driver_number_registry enable row level security;

revoke all on table public.driver_number_registry from public, anon, authenticated;
grant select on table public.driver_number_registry to authenticated;

drop policy if exists "staff read driver numbers" on public.driver_number_registry;
create policy "staff read driver numbers"
  on public.driver_number_registry
  for select
  to authenticated
  using ((select public.is_staff()));

drop policy if exists "drivers read own number" on public.driver_number_registry;
create policy "drivers read own number"
  on public.driver_number_registry
  for select
  to authenticated
  using (
    state = 'assigned'
    and driver_id in (
      select d.id from public.drivers as d
      where d.auth_user_id = (select auth.uid())
    )
  );

-- ---------------------------------------------------------------------------
-- Allocation (concurrency safe: transaction advisory lock + primary key)
-- ---------------------------------------------------------------------------
create or replace function public.driver_number_allocate(
  p_driver_id uuid,
  p_requested smallint default null
)
returns smallint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing smallint;
  v_number smallint;
  v_state text;
begin
  if p_driver_id is null then
    raise exception 'DRIVER_REQUIRED' using errcode = '22023';
  end if;

  -- Serialise every allocation so two concurrent callers can never pick the
  -- same number (the primary key is the final guard either way).
  perform pg_advisory_xact_lock(hashtext('mg_driver_number_allocation'));

  if not exists (select 1 from public.drivers where id = p_driver_id) then
    raise exception 'DRIVER_NOT_FOUND' using errcode = '22023';
  end if;

  select r.driver_number into v_existing
  from public.driver_number_registry as r
  where r.driver_id = p_driver_id and r.state = 'assigned';

  if v_existing is not null then
    if p_requested is null or p_requested = v_existing then
      return v_existing;
    end if;
    raise exception 'DRIVER_ALREADY_NUMBERED:%', v_existing using errcode = '23505';
  end if;

  -- Any allocation through this function is an explicit decision, so it
  -- resolves a pending hold.
  delete from public.driver_number_holds where driver_id = p_driver_id;

  if p_requested is not null then
    if p_requested < 30 or p_requested > 99 then
      raise exception 'DRIVER_NUMBER_OUT_OF_RANGE' using errcode = '22023';
    end if;

    select r.state into v_state
    from public.driver_number_registry as r
    where r.driver_number = p_requested
    for update;

    if v_state is null then
      insert into public.driver_number_registry
        (driver_number, driver_id, state, assigned_at)
      values (p_requested, p_driver_id, 'assigned', now());
    elsif v_state = 'reserved' then
      -- Explicit staff decision to hand a reserved number (e.g. 32) out.
      update public.driver_number_registry
      set driver_id = p_driver_id,
          state = 'assigned',
          assigned_at = now(),
          updated_at = now()
      where driver_number = p_requested;
    else
      raise exception 'DRIVER_NUMBER_UNAVAILABLE' using errcode = '23505';
    end if;

    return p_requested;
  end if;

  -- Lowest number that has never been used or reserved.
  select n::smallint into v_number
  from generate_series(30, 99) as n
  where not exists (
    select 1 from public.driver_number_registry as r
    where r.driver_number = n
  )
  order by n
  limit 1;

  if v_number is null then
    raise exception 'DRIVER_NUMBERS_EXHAUSTED' using errcode = '53400';
  end if;

  insert into public.driver_number_registry
    (driver_number, driver_id, state, assigned_at)
  values (v_number, p_driver_id, 'assigned', now());

  return v_number;
end;
$$;

revoke all on function public.driver_number_allocate(uuid, smallint)
  from public, anon, authenticated;

-- New / re-activated driver rows get a number automatically. Exhaustion is
-- reported as a warning (and shows as "unassigned" to staff) instead of
-- blocking dispatch from saving the driver.
create or replace function public.driver_number_auto_assign()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(new.active, false)
     and new.auth_user_id is not null
     and not exists (select 1 from public.driver_number_holds where driver_id = new.id) then
    begin
      perform public.driver_number_allocate(new.id, null);
    exception when sqlstate '53400' then
      raise warning 'DRIVER_NUMBERS_EXHAUSTED: driver % has no driver number', new.id;
    end;
  end if;
  return new;
end;
$$;

revoke all on function public.driver_number_auto_assign()
  from public, anon, authenticated;

drop trigger if exists driver_number_auto_assign on public.drivers;
create trigger driver_number_auto_assign
  after insert or update of active, auth_user_id on public.drivers
  for each row
  execute function public.driver_number_auto_assign();

-- ---------------------------------------------------------------------------
-- Staff (dispatch) helpers
-- ---------------------------------------------------------------------------
create or replace function public.staff_driver_numbers()
returns table (
  driver_id uuid,
  driver_name text,
  driver_active boolean,
  driver_number smallint,
  number_state text,
  reserved_for text,
  assigned_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_staff() then
    raise exception 'NOT_AUTHORIZED' using errcode = '42501';
  end if;

  return query
  select d.id, d.full_name, d.active, r.driver_number,
         coalesce(r.state, case when h.driver_id is not null then 'held' else 'unassigned' end),
         coalesce(r.reserved_for, h.reason), r.assigned_at
  from public.drivers as d
  left join public.driver_number_registry as r
    on r.driver_id = d.id and r.state = 'assigned'
  left join public.driver_number_holds as h
    on h.driver_id = d.id and r.driver_number is null
  union all
  select null::uuid, null::text, null::boolean, r.driver_number,
         r.state, r.reserved_for, null::timestamptz
  from public.driver_number_registry as r
  where r.state = 'reserved'
  order by 4 nulls last, 2;
end;
$$;

revoke all on function public.staff_driver_numbers() from public, anon;
grant execute on function public.staff_driver_numbers() to authenticated;

create or replace function public.staff_assign_driver_number(
  p_driver_id uuid,
  p_driver_number smallint default null
)
returns smallint
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_staff() then
    raise exception 'NOT_AUTHORIZED' using errcode = '42501';
  end if;
  return public.driver_number_allocate(p_driver_id, p_driver_number);
end;
$$;

revoke all on function public.staff_assign_driver_number(uuid, smallint) from public, anon;
grant execute on function public.staff_assign_driver_number(uuid, smallint) to authenticated;

-- Retiring keeps the row (and the driver link) so the number is never reused.
create or replace function public.staff_retire_driver_number(
  p_driver_number smallint,
  p_note text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_staff() then
    raise exception 'NOT_AUTHORIZED' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('mg_driver_number_allocation'));

  update public.driver_number_registry
  set state = 'retired',
      retired_at = now(),
      updated_at = now(),
      note = coalesce(p_note, note)
  where driver_number = p_driver_number
    and state = 'assigned';

  if not found then
    raise exception 'DRIVER_NUMBER_NOT_ASSIGNED' using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.staff_retire_driver_number(smallint, text) from public, anon;
grant execute on function public.staff_retire_driver_number(smallint, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Backfill: reserve 32, then number every other approved driver 30, 31, 33...
-- ---------------------------------------------------------------------------
do $$
declare
  v_andre uuid;
  v_matches integer;
  r record;
begin
  perform pg_advisory_xact_lock(hashtext('mg_driver_number_allocation'));

  -- Exact, case-insensitive name match on an approved driver account only.
  select count(*), min(d.id::text)::uuid
  into v_matches, v_andre
  from public.drivers as d
  join public.profiles as p on p.id = d.auth_user_id
  join auth.users as u on u.id = d.auth_user_id
  where coalesce(d.active, false)
    and lower(coalesce(p.role, '')) = 'driver'
    and p.team_disabled_at is null
    and u.deleted_at is null
    and (u.banned_until is null or u.banned_until <= now())
    and (
      lower(btrim(coalesce(d.full_name, ''))) = 'andre villa'
      or lower(btrim(coalesce(p.full_name, ''))) = 'andre villa'
    );

  if not exists (select 1 from public.driver_number_registry where driver_number = 32) then
    if v_matches = 1
       and not exists (
         select 1 from public.driver_number_registry
         where driver_id = v_andre and state = 'assigned'
       ) then
      insert into public.driver_number_registry
        (driver_number, driver_id, state, reserved_for, assigned_at, note)
      values (32, v_andre, 'assigned', 'Andre Villa', now(),
              'Assigned at migration: single exact approved-driver name match');
    else
      insert into public.driver_number_registry
        (driver_number, state, reserved_for, note)
      values (32, 'reserved', 'Andre Villa',
              format('Reserved at migration: %s exact approved-driver match(es); assign with staff_assign_driver_number(driver_id, 32)', v_matches));
      raise notice 'DRIVER_NUMBER_32_RESERVED: % exact match(es) for Andre Villa; left unassigned', v_matches;
    end if;
  end if;

  -- While 32 is unassigned, do not auto-number any driver whose name looks
  -- like it could be Andre Villa: giving that account 30/31/33 would burn a
  -- number that can never be recycled. Staff confirm and assign explicitly.
  if exists (select 1 from public.driver_number_registry
             where driver_number = 32 and state = 'reserved') then
    insert into public.driver_number_holds (driver_id, reason)
    select d.id, 'Possible match for reserved number 32 (Andre Villa); confirm identity before assigning'
    from public.drivers as d
    left join public.profiles as p on p.id = d.auth_user_id
    where (
        lower(coalesce(d.full_name, '')) ~ '(\mandr|\mvilla)'
        or lower(coalesce(p.full_name, '')) ~ '(\mandr|\mvilla)'
      )
      and not exists (
        select 1 from public.driver_number_registry as x
        where x.driver_id = d.id and x.state = 'assigned'
      )
    on conflict (driver_id) do nothing;
  end if;

  for r in
    select d.id
    from public.drivers as d
    where coalesce(d.active, false)
      and d.auth_user_id is not null
      and not exists (
        select 1 from public.driver_number_registry as x
        where x.driver_id = d.id and x.state = 'assigned'
      )
      and not exists (
        select 1 from public.driver_number_holds as h where h.driver_id = d.id
      )
    order by d.created_at nulls last, d.id
  loop
    begin
      perform public.driver_number_allocate(r.id, null);
    exception when sqlstate '53400' then
      raise warning 'DRIVER_NUMBERS_EXHAUSTED: driver % left without a number', r.id;
    end;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Sign-in throttling (server-only; no client access at all)
-- ---------------------------------------------------------------------------
create table if not exists public.driver_login_throttle (
  scope text not null check (scope in ('ip', 'account')),
  key_hash text not null,
  failures integer not null default 0,
  lockouts integer not null default 0,
  locked_until timestamptz,
  last_attempt_at timestamptz not null default now(),
  primary key (scope, key_hash)
);

comment on table public.driver_login_throttle is
  'Server-only driver sign-in throttle. Keys are SHA-256 hashes (no raw IP or driver number stored).';

alter table public.driver_login_throttle enable row level security;
revoke all on table public.driver_login_throttle from public, anon, authenticated;

create index if not exists driver_login_throttle_last_attempt_idx
  on public.driver_login_throttle (last_attempt_at);

-- Thresholds: account 5 attempts, IP 20 attempts per 24h window. Each lockout
-- doubles: 30s, 60s, 2m ... capped at 1h (account) / 1h (IP).
create or replace function public.driver_login_throttle_hit(
  p_scope text,
  p_key_hash text,
  p_threshold integer,
  p_base_seconds integer
)
returns public.driver_login_throttle
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.driver_login_throttle;
begin
  insert into public.driver_login_throttle (scope, key_hash, failures, last_attempt_at)
  values (p_scope, p_key_hash, 0, now())
  on conflict (scope, key_hash) do nothing;

  select * into v_row
  from public.driver_login_throttle
  where scope = p_scope and key_hash = p_key_hash
  for update;

  if v_row.locked_until is not null and v_row.locked_until > now() then
    return v_row;
  end if;

  if v_row.last_attempt_at < now() - interval '24 hours' then
    v_row.failures := 0;
    v_row.lockouts := 0;
  end if;

  v_row.failures := v_row.failures + 1;
  v_row.last_attempt_at := now();

  if v_row.failures >= p_threshold then
    v_row.locked_until := now() + make_interval(
      secs => least(3600, p_base_seconds * power(2, least(v_row.lockouts, 12)))
    );
    v_row.lockouts := v_row.lockouts + 1;
    v_row.failures := 0;
  else
    v_row.locked_until := null;
  end if;

  update public.driver_login_throttle
  set failures = v_row.failures,
      lockouts = v_row.lockouts,
      locked_until = v_row.locked_until,
      last_attempt_at = v_row.last_attempt_at
  where scope = p_scope and key_hash = p_key_hash;

  -- The attempt that triggers the lock is still allowed to proceed.
  v_row.locked_until := case
    when v_row.failures = 0 and v_row.lockouts > 0 then null
    else v_row.locked_until
  end;
  return v_row;
end;
$$;

revoke all on function public.driver_login_throttle_hit(text, text, integer, integer)
  from public, anon, authenticated;

-- Called by the driver-login endpoint (service role) BEFORE checking the
-- password. Every attempt is counted pessimistically up front, so bursts of
-- parallel requests cannot slip past the limit. Returns the auth email only
-- for an approved, enabled driver; everything else is a generic "invalid".
create or replace function public.driver_login_begin(
  p_driver_number integer,
  p_client_ip text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ip_hash text := encode(sha256(convert_to('ip:' || coalesce(p_client_ip, 'unknown'), 'UTF8')), 'hex');
  v_acct_hash text := encode(sha256(convert_to('driver:' || coalesce(p_driver_number::text, 'none'), 'UTF8')), 'hex');
  v_ip public.driver_login_throttle;
  v_acct public.driver_login_throttle;
  v_retry timestamptz;
  v_user_id uuid;
  v_email text;
begin
  -- Refuse up front if either bucket is currently locked (no increment).
  select greatest(
    (select locked_until from public.driver_login_throttle
      where scope = 'ip' and key_hash = v_ip_hash and locked_until > now()),
    (select locked_until from public.driver_login_throttle
      where scope = 'account' and key_hash = v_acct_hash and locked_until > now())
  ) into v_retry;

  if v_retry is not null then
    return jsonb_build_object(
      'status', 'locked',
      'retry_after', greatest(1, ceil(extract(epoch from (v_retry - now()))))::integer
    );
  end if;

  v_ip := public.driver_login_throttle_hit('ip', v_ip_hash, 20, 60);
  v_acct := public.driver_login_throttle_hit('account', v_acct_hash, 5, 30);

  v_retry := greatest(
    case when v_ip.locked_until > now() then v_ip.locked_until end,
    case when v_acct.locked_until > now() then v_acct.locked_until end
  );
  if v_retry is not null then
    return jsonb_build_object(
      'status', 'locked',
      'retry_after', greatest(1, ceil(extract(epoch from (v_retry - now()))))::integer
    );
  end if;

  if p_driver_number is not null and p_driver_number between 30 and 99 then
    select u.id, u.email
    into v_user_id, v_email
    from public.driver_number_registry as r
    join public.drivers as d on d.id = r.driver_id
    join public.profiles as p on p.id = d.auth_user_id
    join auth.users as u on u.id = d.auth_user_id
    where r.driver_number = p_driver_number
      and r.state = 'assigned'
      and coalesce(d.active, false)
      and lower(coalesce(p.role, '')) = 'driver'
      and p.team_disabled_at is null
      and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and u.email is not null;
  end if;

  if v_user_id is null then
    return jsonb_build_object(
      'status', 'invalid',
      'failures', greatest(v_ip.failures, v_acct.failures)
    );
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'user_id', v_user_id,
    'email', v_email,
    'failures', greatest(v_ip.failures, v_acct.failures)
  );
end;
$$;

revoke all on function public.driver_login_begin(integer, text) from public, anon, authenticated;
grant execute on function public.driver_login_begin(integer, text) to service_role;

-- Called after the password check succeeded: clear the account bucket and
-- give the IP back the attempt that was counted up front.
create or replace function public.driver_login_succeeded(
  p_driver_number integer,
  p_client_ip text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ip_hash text := encode(sha256(convert_to('ip:' || coalesce(p_client_ip, 'unknown'), 'UTF8')), 'hex');
  v_acct_hash text := encode(sha256(convert_to('driver:' || coalesce(p_driver_number::text, 'none'), 'UTF8')), 'hex');
begin
  update public.driver_login_throttle
  set failures = 0, lockouts = 0, locked_until = null, last_attempt_at = now()
  where scope = 'account' and key_hash = v_acct_hash;

  update public.driver_login_throttle
  set failures = greatest(0, failures - 1)
  where scope = 'ip' and key_hash = v_ip_hash
    and (locked_until is null or locked_until <= now());
end;
$$;

revoke all on function public.driver_login_succeeded(integer, text) from public, anon, authenticated;
grant execute on function public.driver_login_succeeded(integer, text) to service_role;

-- Housekeeping: throttle rows idle for 7 days can be pruned.
create or replace function public.driver_login_throttle_prune()
returns integer
language sql
security definer
set search_path = ''
as $$
  with d as (
    delete from public.driver_login_throttle
    where last_attempt_at < now() - interval '7 days'
      and (locked_until is null or locked_until < now())
    returning 1
  )
  select count(*)::integer from d;
$$;

revoke all on function public.driver_login_throttle_prune() from public, anon, authenticated;
grant execute on function public.driver_login_throttle_prune() to service_role;
