-- Privacy layer P2 (docs/PRIVACY_GAP_REPORT.md), owner-approved 2026-11-30
-- with HARD delete. 33_Security_and_Privacy.md §4; 00_Master §14.
--
--   delete_my_profile(p_profile_id) — hard delete of ONE Profile the
--   caller's Account owns, and everything recorded on it.
--
-- Mirrors delete_my_account() (20261130120000_privacy_account_controls.sql)
-- scoped to one Profile. delete_my_account() itself is NOT changed: sharing
-- a helper would have meant replacing that function, and its behaviour is
-- covered by its own tests; the per-profile table list below is the same
-- list in the same order, and the integration test checks that no row in
-- any table still references the deleted Profile afterwards, so a new
-- profile-scoped table that is missing here fails the suite.
--
-- Rules, in order (each SQLSTATE is mapped by the API, profile.service.ts):
--   42501  not authenticated.
--   P0401  reauthentication_required: no sign-in in the last 300 s
--          (recent_authentication(), same step-up as account deletion).
--          Checked before anything about the Profile, so a stale session
--          learns nothing about which ids exist.
--   P0404  profile_not_found: the Profile does not exist, or the caller's
--          Account does not OWN it (profile.account_id). Holding a guardian
--          grant (any scope, including full_management) or any other kind of
--          access is not ownership. Same error for both, so existence is not
--          revealed by this function.
--   P0422  use_account_deletion: the Profile is the Account's last adult
--          Profile. Reasoning: the schema has no explicit "primary"/"self"
--          Profile column. Auth provisioning (handle_new_auth_identity,
--          20260825122100) creates exactly one adult Profile for the account
--          holder when the Account has none, and nothing else marks a Profile
--          as the holder's own. An Account with no adult Profile left has no
--          Profile for its own holder, so removing the last adult Profile is
--          in substance account deletion and must go through
--          delete_my_account() (which also removes the Auth user). Any other
--          adult Profile, and every child Profile, can be deleted here. The
--          Account's Profile rows are locked first, so two concurrent calls
--          cannot each delete "the other" adult Profile.
--   P0409  profile_has_shared_records: deleting would change a record that
--          does not belong to this Profile (another Profile's or another
--          Account's history — e.g. a meal logged elsewhere with this
--          Profile's recipe, a personalized variant of it). Historical
--          records are never rewritten; the whole deletion rolls back and
--          support handles the case (as D-009 for account deletion).
--
-- Child Profiles: the owning Account is the child's guardian of record
-- (is_child_profile_created_by_caller, 20260825121000); the deletion is
-- guardian-verified by the same step-up re-authentication. Every
-- guardian_authorization row of the child — active and revoked — is
-- deleted with it (§4: a revoked grant is kept as an audit record "until
-- the child Profile itself is deleted").
--
-- Deleted, for the one Profile: every profile-scoped table (same list and
-- order as delete_my_account), the child's guardian grants, recipes
-- authored under the Profile (versions, ingredients, instructions cascade),
-- and import jobs requested under it (raw content and AI extraction
-- cascade: 33 §4 "purged on profile/account deletion"). Account-level
-- rows (recipes and import jobs with no Profile attribution, consents,
-- sessions) are not Profile data and stay.
--
-- Audit: existing audit_event rows have no foreign key to profile
-- (subject_id is a plain uuid), so nothing in audit_event is updated or
-- deleted, and the audit_event guard is not involved. One new row records
-- the deletion: actor = caller, subject = the Profile id, payload only
-- {"profile_kind": "adult"|"child"} — no name, birth date or health data.
--
-- One existing grant and policy change (D-010, found by QA): `authenticated`
-- could DELETE from profile directly through PostgREST under policy
-- profile_delete_managed, skipping every rule above (owner check, step-up,
-- last-adult rule, shared-records rollback, audit row). DELETE on profile is
-- revoked and that policy dropped, so delete_my_profile() and
-- delete_my_account() are the only ways to delete a profile. No API or app
-- code deleted profiles directly. No table or column is changed.

create function delete_my_profile(p_profile_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account uuid := auth.uid();
  v_is_child boolean;
  v_tables text[] := array[
    -- leaves first, so no set-null action ever touches a row that survives
    'planned_actual_link', 'planned_meal_item_skip', 'grocery_purchase', 'grocery_item_shopping_adjustment',
    'grocery_item_already_have', 'grocery_manual_item', 'grocery_list_item_source', 'grocery_list_item',
    'grocery_list', 'planned_meal_item', 'planned_meal', 'meal_plan_day', 'meal_plan', 'meal_item', 'meal_log',
    'recipe_personalized_variant', 'effective_target_snapshot', 'weight_measurement', 'clinician_target',
    'nutrition_target', 'goal', 'activity', 'workout', 'sleep', 'recovery', 'wearable_connection',
    'child_profile_extension'
  ];
  v_table text;
begin
  if v_account is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if not recent_authentication(300) then
    raise exception 'reauthentication_required' using errcode = 'P0401';
  end if;

  -- Serialize with any other deletion on this Account (last-adult rule).
  perform 1 from profile where account_id = v_account order by id for update;

  select is_child into v_is_child from profile where id = p_profile_id and account_id = v_account;
  if not found then
    raise exception 'profile_not_found' using errcode = 'P0404';
  end if;

  if not v_is_child and not exists (
    select 1 from profile where account_id = v_account and not is_child and id <> p_profile_id
  ) then
    raise exception 'use_account_deletion' using errcode = 'P0422';
  end if;

  begin
    foreach v_table in array v_tables loop
      execute format('delete from %I where profile_id = $1', v_table) using p_profile_id;
    end loop;

    -- Every grant on a child Profile, active or revoked (33 §4).
    delete from guardian_authorization where child_profile_id = p_profile_id;

    -- Recipes authored under this Profile. One logged, planned or varied by
    -- another Profile or Account is their history: the RESTRICT foreign key
    -- stops the deletion (P0409 below).
    delete from recipe where created_by_profile_id = p_profile_id;

    -- Raw imported content requested under this Profile (33 §4).
    delete from import_job where requested_by_profile_id = p_profile_id;

    delete from profile where id = p_profile_id;

    insert into audit_event (actor_account_id, actor_type, event_type, subject_type, subject_id, event_payload, occurred_at)
    values (
      v_account, 'user', 'profile_deleted', 'profile', p_profile_id,
      jsonb_build_object('profile_kind', case when v_is_child then 'child' else 'adult' end),
      now()
    );
  exception
    when foreign_key_violation or raise_exception or check_violation then
      raise exception 'profile_has_shared_records' using errcode = 'P0409';
  end;
end;
$$;

revoke all on function delete_my_profile(uuid) from public;
revoke all on function delete_my_profile(uuid) from anon;
grant execute on function delete_my_profile(uuid) to authenticated;

-- D-010: close the direct-delete path.
drop policy if exists profile_delete_managed on profile;
revoke delete on profile from authenticated;
