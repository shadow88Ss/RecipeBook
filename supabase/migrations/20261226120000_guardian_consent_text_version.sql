-- Guardian consent text version (security audit 2026-12-07 finding F6; D-022).
-- Specs: 00_Master §10.1; 33_Security_and_Privacy.md §2.5, §5;
-- UAE PDPL (Federal Decree-Law 45/2021) art. 6: the controller must be able
-- to demonstrate the consent it relies on, so the record says WHICH consent
-- text the parent or guardian accepted, not only that and when they did.
--
-- Additive only. No table, column, policy, function or row is dropped, and
-- no existing row is read or changed:
--
-- 1. guardian_authorization.consent_text_version text NULL, CHECK
--    YYYY-MM-DD (the same version format as account_consent.version).
--    NULL means "recorded before versioning" (every row written before this
--    migration) and stays NULL: history is not rewritten or guessed.
--
-- 2. enforce_guardian_authorization_immutable_columns() (20260825121100)
--    also freezes consent_text_version after insert (CREATE OR REPLACE,
--    same trigger; search_path pinned as in 20261207130000 F4).
--
-- 3. create_my_profile(text, boolean, date, boolean, text) — new 5-argument
--    overload: the same rules as the 4-argument function (copied unchanged
--    from 20261207120000), plus p_guardian_consent_version:
--      child: required, YYYY-MM-DD, stored on the bootstrap
--             guardian_authorization row;
--      adult: must be null.
--    New reasons (22023, input checks, after guardian_consent_required):
--      guardian_consent_version_required  child without a version.
--      invalid_guardian_consent_version   not YYYY-MM-DD.
--      guardian_consent_not_applicable    adult with a version (existing reason).
--
-- 4. create_my_profile(text, boolean, date, boolean) — the 4-argument
--    function is replaced by a wrapper that calls the 5-argument one with a
--    NULL version. Adults are unaffected; a child created through it is now
--    refused with guardian_consent_version_required, so no new child consent
--    can be recorded without its text version (also not by a direct
--    Supabase RPC call). Grants and search_path are kept (CREATE OR REPLACE).
--    Deploy order: CI applies this migration (migrate-dev) and then deploys
--    the API that calls the 5-argument function. Between the two steps (a
--    few minutes on DEV) the old API can still create adults but not
--    children. Nothing is dropped, so no rollback needs a DROP of user data.
--
-- The audit row is unchanged ({"profile_kind"} only): the version lives on
-- the grant row, which is kept for the life of the child Profile.
--
-- The consent TEXT itself is the owner's (DEFECT_REGISTER D-022 /
-- PRIVACY_GAP_REPORT); the app sends the version of the text it showed.

-- 1. Column ------------------------------------------------------------
alter table guardian_authorization
  add column consent_text_version text
  constraint guardian_authorization_consent_text_version_format
    check (consent_text_version is null or consent_text_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$');

comment on column guardian_authorization.consent_text_version is
  'Version (YYYY-MM-DD) of the parent/guardian consent text accepted with this grant. NULL: recorded before versioning (2026-12-26).';

-- 2. Immutable after insert ---------------------------------------------
create or replace function enforce_guardian_authorization_immutable_columns()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.guardian_account_id is distinct from old.guardian_account_id
    or new.child_profile_id is distinct from old.child_profile_id
    or new.authorization_scope is distinct from old.authorization_scope
    or new.granted_by_account_id is distinct from old.granted_by_account_id
    or new.consented_at is distinct from old.consented_at
    or new.consent_text_version is distinct from old.consent_text_version
  then
    raise exception 'guardian_authorization %: only revoked_at/revoked_by_account_id may be updated', old.id;
  end if;
  return new;
end;
$$;

-- 3. create_my_profile, 5 arguments ------------------------------------
create function create_my_profile(
  p_display_name text,
  p_is_child boolean,
  p_date_of_birth date,
  p_guardian_consent boolean,
  p_guardian_consent_version text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_account uuid := auth.uid();
  v_name text := btrim(p_display_name);
  v_today date := (now() at time zone 'UTC')::date;
  v_adult_cutoff date := ((now() at time zone 'UTC')::date - interval '18 years')::date;
  v_profile uuid;
begin
  if v_account is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if p_is_child is null then
    raise exception 'invalid_profile_kind' using errcode = '22023';
  end if;
  if v_name is null or length(v_name) = 0 or length(v_name) > 200 then
    raise exception 'invalid_display_name' using errcode = '22023';
  end if;
  if p_date_of_birth is not null and p_date_of_birth > v_today then
    raise exception 'date_of_birth_in_future' using errcode = '22023';
  end if;

  if p_is_child then
    if p_date_of_birth is null then
      raise exception 'date_of_birth_required' using errcode = '22023';
    end if;
    if p_guardian_consent is distinct from true then
      raise exception 'guardian_consent_required' using errcode = '22023';
    end if;
    if p_guardian_consent_version is null then
      raise exception 'guardian_consent_version_required' using errcode = '22023';
    end if;
    if p_guardian_consent_version !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception 'invalid_guardian_consent_version' using errcode = '22023';
    end if;
    -- Under 18 on the creation date: born after (today - 18 years).
    if p_date_of_birth <= v_adult_cutoff then
      raise exception 'child_age_out_of_range' using errcode = 'P0422';
    end if;
    if not recent_authentication(300) then
      raise exception 'reauthentication_required' using errcode = 'P0401';
    end if;
  else
    if p_guardian_consent or p_guardian_consent_version is not null then
      raise exception 'guardian_consent_not_applicable' using errcode = '22023';
    end if;
    if p_date_of_birth is not null and p_date_of_birth > v_adult_cutoff then
      raise exception 'adult_age_out_of_range' using errcode = 'P0422';
    end if;
  end if;

  -- Per-Account cap, serialised per Account until this transaction ends
  -- (same lock key as before, so both signatures share it).
  perform pg_advisory_xact_lock(hashtextextended('create_my_profile:' || v_account::text, 0));
  if (select count(*) from profile where account_id = v_account and deleted_at is null) >= 10 then
    raise exception 'profile_limit_reached' using errcode = 'P0422';
  end if;

  insert into profile (account_id, display_name, is_child, date_of_birth)
  values (v_account, v_name, p_is_child, p_date_of_birth)
  returning id into v_profile;

  if p_is_child then
    insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at, consent_text_version)
    values (v_account, v_profile, 'full_management', v_account, now(), p_guardian_consent_version);

    insert into child_profile_extension (profile_id, guardian_pediatric_workflow_enabled)
    values (v_profile, false);
  end if;

  insert into audit_event (actor_account_id, actor_type, event_type, subject_type, subject_id, event_payload, occurred_at)
  values (
    v_account, 'user', 'profile_created', 'profile', v_profile,
    jsonb_build_object('profile_kind', case when p_is_child then 'child' else 'adult' end),
    now()
  );

  return v_profile;
end;
$$;

revoke all on function create_my_profile(text, boolean, date, boolean, text) from public;
revoke all on function create_my_profile(text, boolean, date, boolean, text) from anon;
grant execute on function create_my_profile(text, boolean, date, boolean, text) to authenticated;

-- 4. The 4-argument function delegates (no child without a version) -------
create or replace function create_my_profile(
  p_display_name text,
  p_is_child boolean,
  p_date_of_birth date,
  p_guardian_consent boolean
)
returns uuid
language sql
security definer
set search_path = public, pg_temp
as $$
  select create_my_profile(p_display_name, p_is_child, p_date_of_birth, p_guardian_consent, null::text);
$$;
