-- Profile and guardian hardening: D-016, D-017 and two low findings from the
-- security audit of "Add a profile" (2026-12-07).
-- Specs: 33_Security_and_Privacy.md §2.4, §2.5, §4, §9;
-- 37_Authentication_and_Login.md §6; 00_Master §10.1.
-- Additive only: no table, column or policy is dropped, and no existing row
-- is read or changed (every new rule is a trigger on UPDATE or a privilege).
--
-- 1. D-016 (high): revocation of a guardian_authorization is one-way.
--    Before: `authenticated` held UPDATE on guardian_authorization (policy
--    guardian_authorization_update_revoke, 20260825122000) and the column
--    trigger (20260825121100) let revoked_at change in either direction, so a
--    guardian could set revoked_at back to null on their own revoked grant,
--    erasing the revocation record and silently regaining access. Consent
--    history is append-only and revoking sets revoked_at (33 §4, §9);
--    revoking guardian access needs a fresh sign-in (37 §6, 33 §2.4).
--    a) revoke_my_guardian_authorization(p_child_profile_id uuid) returns
--       uuid (the revoked grant's id): the caller steps down from THEIR OWN
--       active grant on that child (33 §2.5: no authority over another
--       guardian). SECURITY DEFINER. revoked_at = now() and
--       revoked_by_account_id = the caller are set by the server, and one
--       audit_event 'guardian_authorization_revoked' is written, payload only
--       {"authorization_scope": ...} (no name, no birth date). Errors:
--         42501  not authenticated (no auth.uid()).
--         P0401  reauthentication_required  no sign-in in the last 300 s.
--         P0404  guardian_authorization_not_found  the caller has no active
--                grant on that child (never granted, already revoked, or
--                not their child): one answer, so nothing is disclosed.
--       Re-authorization after revocation is not possible from the client
--       (no INSERT since D-012, no un-revoke now); it belongs to the future
--       guardian workflow (33 §2.5).
--    b) UPDATE on guardian_authorization is revoked from `authenticated`, so
--       the function is the only client path. The UPDATE policy is left in
--       place (inert without the grant; nothing dropped).
--    c) Defence in depth, for any role (including a future server-side
--       workflow): a second BEFORE UPDATE trigger,
--       guardian_authorization_revoke_once(), allows exactly one change in a
--       row's life, active -> revoked:
--         - a revoked row (old.revoked_at not null) can never change;
--         - an update that leaves revoked_at null is refused (so revoked_at
--           cannot be cleared and revoked_by cannot be set alone);
--         - revoked_at is set to now(), and revoked_by_account_id to
--           auth.uid() when there is a signed-in caller (a caller cannot
--           record someone else as the revoker or back-date it); without
--           auth.uid() the given revoked_by_account_id is kept (CHECK
--           guardian_authorization_revoked_by_requires_revoked_at still
--           requires one).
--       Refusals raise SQLSTATE 23514, constraint
--       guardian_authorization_revoke_once. The existing immutable-columns
--       trigger is unchanged and still runs first (trigger name order).
--
-- 2. D-017 (high): the date-of-birth rules hold in the database for UPDATE.
--    `authenticated` keeps UPDATE on profile (display name and date of birth
--    edits, PATCH /v1/profiles/:id), but date_of_birth had no rule in the
--    database, so a direct Supabase REST PATCH could give an adult Profile a
--    5-year-old's birth date (a child without guardian consent) or a child a
--    future or 18+ one. D-013 fixed only the API path.
--    BEFORE UPDATE OF date_of_birth trigger enforce_profile_date_of_birth()
--    applies create_my_profile()'s rules, same "today" (UTC date), same
--    18-year cutoff (date - interval '18 years'), same SQLSTATE and message,
--    checked in the same order:
--      22023  date_of_birth_in_future
--      22023  date_of_birth_required     child set to null (fires before
--                                        CHECK profile_child_requires_dob).
--      P0422  child_age_out_of_range     child aged 18 or over by the new date.
--      P0422  adult_age_out_of_range     adult under 18 by the new date.
--    It applies to every role. An update that does not change the date
--    (is not distinct from the old value) is allowed, so a row that already
--    exists — e.g. a child Profile whose holder has since turned 18
--    (is_child is immutable) — never blocks an update that only repeats it.
--    INSERT is not affected (create_my_profile() checks it; INSERT on
--    profile is revoked from `authenticated`, D-012), so existing data
--    cannot make this migration fail.
--
-- 3. F5 (low): INSERT and UPDATE on child_profile_extension revoked from
--    `authenticated`. create_my_profile() creates the row; nothing in the
--    API or app writes it (checked 2026-12-07: api/src, mobile/src).
--    Policies child_profile_extension_insert_managed / _update_managed are
--    left in place (inert without the grants).
--
-- 4. F4 (low): search_path = public, pg_temp on create_my_profile() and on
--    the functions created here, so a temporary object can never shadow a
--    public one inside a SECURITY DEFINER body.

-- ------------------------------------------------------------------
-- 1c. One-way revocation trigger (defence in depth, any role)
-- ------------------------------------------------------------------
create function guardian_authorization_revoke_once()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if old.revoked_at is not null then
    raise exception 'guardian_authorization_already_revoked'
      using errcode = '23514', constraint = 'guardian_authorization_revoke_once';
  end if;
  if new.revoked_at is null then
    raise exception 'guardian_authorization_only_revocation_allowed'
      using errcode = '23514', constraint = 'guardian_authorization_revoke_once';
  end if;
  new.revoked_at := now();
  if auth.uid() is not null then
    new.revoked_by_account_id := auth.uid();
  end if;
  return new;
end;
$$;

revoke all on function guardian_authorization_revoke_once() from public;

create trigger trg_guardian_authorization_revoke_once
  before update on guardian_authorization
  for each row execute function guardian_authorization_revoke_once();

-- ------------------------------------------------------------------
-- 1a. revoke_my_guardian_authorization()
-- ------------------------------------------------------------------
create function revoke_my_guardian_authorization(p_child_profile_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_account uuid := auth.uid();
  v_grant uuid;
  v_scope guardian_authorization_scope;
begin
  if v_account is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if not recent_authentication(300) then
    raise exception 'reauthentication_required' using errcode = 'P0401';
  end if;

  update guardian_authorization
     set revoked_at = now(), revoked_by_account_id = v_account
   where guardian_account_id = v_account
     and child_profile_id = p_child_profile_id
     and revoked_at is null
  returning id, authorization_scope into v_grant, v_scope;
  if v_grant is null then
    raise exception 'guardian_authorization_not_found' using errcode = 'P0404';
  end if;

  insert into audit_event (actor_account_id, actor_type, event_type, subject_type, subject_id, event_payload, occurred_at)
  values (
    v_account, 'user', 'guardian_authorization_revoked', 'guardian_authorization', v_grant,
    jsonb_build_object('authorization_scope', v_scope),
    now()
  );

  return v_grant;
end;
$$;

revoke all on function revoke_my_guardian_authorization(uuid) from public;
revoke all on function revoke_my_guardian_authorization(uuid) from anon;
grant execute on function revoke_my_guardian_authorization(uuid) to authenticated;

-- 1b. No direct client UPDATE.
revoke update on guardian_authorization from authenticated;

-- ------------------------------------------------------------------
-- 2. Date-of-birth rules on UPDATE (D-017)
-- ------------------------------------------------------------------
create function enforce_profile_date_of_birth()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_today date := (now() at time zone 'UTC')::date;
  v_adult_cutoff date := ((now() at time zone 'UTC')::date - interval '18 years')::date;
begin
  if new.date_of_birth is not distinct from old.date_of_birth then
    return new;
  end if;
  if new.date_of_birth is not null and new.date_of_birth > v_today then
    raise exception 'date_of_birth_in_future' using errcode = '22023';
  end if;
  if new.is_child then
    if new.date_of_birth is null then
      raise exception 'date_of_birth_required' using errcode = '22023';
    end if;
    if new.date_of_birth <= v_adult_cutoff then
      raise exception 'child_age_out_of_range' using errcode = 'P0422';
    end if;
  elsif new.date_of_birth is not null and new.date_of_birth > v_adult_cutoff then
    raise exception 'adult_age_out_of_range' using errcode = 'P0422';
  end if;
  return new;
end;
$$;

revoke all on function enforce_profile_date_of_birth() from public;

create trigger trg_profile_date_of_birth_rules
  before update of date_of_birth on profile
  for each row execute function enforce_profile_date_of_birth();

-- ------------------------------------------------------------------
-- 3. child_profile_extension is written only by create_my_profile() (F5)
-- ------------------------------------------------------------------
revoke insert, update on child_profile_extension from authenticated;

-- ------------------------------------------------------------------
-- 4. Pinned search_path (F4)
-- ------------------------------------------------------------------
alter function create_my_profile(text, boolean, date, boolean) set search_path = public, pg_temp;
