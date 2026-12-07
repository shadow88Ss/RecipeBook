-- Add a profile (adult family member or child), and D-012.
-- Plan: tech-lead "Add a profile" plan, decisions D1-D8 (2026-12-07).
-- Specs: 00_Master §7.1, §7.4, §10.1, §10.3; 33_Security_and_Privacy.md
-- §2.2, §2.4, §2.5, §5; 37_Authentication_and_Login.md §6, §11;
-- 29_Data_Model_Data_Dictionary.md §4-§6.
--
-- 1. create_my_profile(p_display_name, p_is_child, p_date_of_birth,
--    p_guardian_consent) returns uuid — creates one Profile owned by the
--    caller's Account, in ONE transaction:
--      adult: the profile row;
--      child: the profile row, the caller's bootstrap guardian_authorization
--             (guardian = granted_by = caller, scope full_management,
--             consented_at = now()) and its child_profile_extension
--             (guardian_pediatric_workflow_enabled = false);
--      both:  one audit_event row 'profile_created', payload only
--             {"profile_kind": "adult"|"child"} (no name, no birth date).
--    Any failure rolls back all of it (one plpgsql statement).
--
--    Product defaults, each from a recognised standard (owner rule
--    2026-12-07, CLAUDE.md "Product defaults follow recognised standards"):
--      - Child = under 18 on the creation date: UAE Federal Law 3/2016
--        ("Wadeema") art. 1, UN Convention on the Rights of the Child art. 1.
--        is_child is immutable, so a child Profile stays a child Profile
--        after its 18th birthday (later work).
--      - A child is created only with a parent/guardian's consent, and only
--        name + date of birth are collected: UAE PDPL (Federal Decree-Law
--        45/2021); 00_Master §10.1 (data minimisation for children).
--      - Adult date of birth is optional; if given it must make the person
--        18 or older (same threshold), so an adult Profile is never a minor.
--      - Creating a child needs a recent sign-in (33 §2.4: actions that
--        change guardian authorization need a fresh reauthentication
--        signal); creating an adult does not.
--      - At most 10 Profiles owned by one Account (plan D6), serialised by a
--        transaction-scoped advisory lock on the Account, so two concurrent
--        calls cannot both take the 10th place.
--    "Today" is the UTC date (now() at time zone 'UTC'): deterministic, and
--    the same in every database session. Effect: between 00:00 and 04:00
--    Asia/Dubai on an 18th birthday the person still counts as under 18.
--    A 29 February birth date reaches 18 on 1 March in non-leap years
--    (date arithmetic: date - interval '18 years').
--
--    Errors, in the order checked (same codes as delete_my_profile();
--    the message is the API reason):
--      42501  not authenticated (no auth.uid()).
--      22023  invalid_profile_kind       p_is_child is null.
--      22023  invalid_display_name       name null, blank, or > 200 chars
--                                        after trimming (same rule as PATCH).
--      22023  date_of_birth_in_future
--      22023  date_of_birth_required     child without a birth date.
--      22023  guardian_consent_required  child without p_guardian_consent = true.
--      22023  guardian_consent_not_applicable  adult with p_guardian_consent = true
--                                        (null or false are accepted for adults).
--      P0422  child_age_out_of_range     child aged 18 or over today.
--      P0422  adult_age_out_of_range     adult birth date making them under 18.
--      P0401  reauthentication_required  child only: no sign-in in the last
--                                        300 s (recent_authentication(300)).
--      P0422  profile_limit_reached      the Account already owns 10 Profiles.
--    Input checks come first: they reveal nothing about the Account, and a
--    user is not asked to sign in again only to be told the date is wrong.
--
-- 2. D-012 (security finding, docs/DEFECT_REGISTER.md):
--    a) policy guardian_authorization_insert_bootstrap also requires
--       guardian_account_id = auth.uid(): bootstrap is a SELF-grant only
--       (33 §2.5). Before, a child's creator could grant any other account
--       access to the child by a direct REST insert. Changed with ALTER
--       POLICY (nothing dropped).
--    b) INSERT on profile and on guardian_authorization is revoked from
--       `authenticated`, so create_my_profile() (rules above) and sign-up
--       provisioning are the only ways to create them, as D-010 did for
--       DELETE. Policy profile_insert_self is left in place but is inert
--       without the grant (not dropped: no DROP in this migration).
--    Sign-up provisioning is unaffected: handle_new_auth_identity()
--    (20260825122100) is a SECURITY DEFINER trigger on auth.identities owned
--    by the table owner, so it never used `authenticated`'s grants.
--    No API or app code inserts into profile or guardian_authorization
--    (checked 2026-12-07: api/src, mobile/src).
--    Behaviour change to note: a guardian who revokes their own grant can
--    no longer create a new grant from the client (no INSERT). This
--    migration alone does NOT make re-granting impossible: the revoked row
--    could still be reactivated by a direct UPDATE that clears revoked_at
--    (D-016). 20261207130000_profile_guardian_hardening.sql makes revocation
--    one-way (no client UPDATE; trigger refuses any change to a revoked
--    row), and only after it is re-granting from the client impossible;
--    re-authorization becomes part of the future guardian workflow (33 §2.5).

create function create_my_profile(
  p_display_name text,
  p_is_child boolean,
  p_date_of_birth date,
  p_guardian_consent boolean
)
returns uuid
language plpgsql
security definer
set search_path = public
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
    -- Under 18 on the creation date: born after (today - 18 years).
    if p_date_of_birth <= v_adult_cutoff then
      raise exception 'child_age_out_of_range' using errcode = 'P0422';
    end if;
    if not recent_authentication(300) then
      raise exception 'reauthentication_required' using errcode = 'P0401';
    end if;
  else
    if p_guardian_consent then
      raise exception 'guardian_consent_not_applicable' using errcode = '22023';
    end if;
    if p_date_of_birth is not null and p_date_of_birth > v_adult_cutoff then
      raise exception 'adult_age_out_of_range' using errcode = 'P0422';
    end if;
  end if;

  -- Per-Account cap, serialised per Account until this transaction ends.
  perform pg_advisory_xact_lock(hashtextextended('create_my_profile:' || v_account::text, 0));
  if (select count(*) from profile where account_id = v_account and deleted_at is null) >= 10 then
    raise exception 'profile_limit_reached' using errcode = 'P0422';
  end if;

  insert into profile (account_id, display_name, is_child, date_of_birth)
  values (v_account, v_name, p_is_child, p_date_of_birth)
  returning id into v_profile;

  if p_is_child then
    insert into guardian_authorization (guardian_account_id, child_profile_id, authorization_scope, granted_by_account_id, consented_at)
    values (v_account, v_profile, 'full_management', v_account, now());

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

revoke all on function create_my_profile(text, boolean, date, boolean) from public;
revoke all on function create_my_profile(text, boolean, date, boolean) from anon;
grant execute on function create_my_profile(text, boolean, date, boolean) to authenticated;

-- D-012 a): bootstrap is a self-grant only.
alter policy guardian_authorization_insert_bootstrap on guardian_authorization
  with check (
    guardian_account_id = auth.uid()
    and granted_by_account_id = auth.uid()
    and is_child_profile_created_by_caller(child_profile_id)
  );

-- D-012 b): no direct inserts.
revoke insert on profile from authenticated;
revoke insert on guardian_authorization from authenticated;
