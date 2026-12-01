-- Privacy layer (P1–P5 of docs/PRIVACY_GAP_REPORT.md), owner-approved
-- 2026-11-30 with HARD delete. 33_Security_and_Privacy.md §2.4, §4, §5;
-- 37_Authentication_and_Login.md §2, §6; 00_Master §14–15.
--
--   1. account_consent          — terms / privacy acceptance per version
--                                 (insert-only, own rows only).
--   2. recent_authentication()  — step-up check: the caller signed in (or
--                                 re-entered the password) in the last
--                                 N seconds, from the Supabase JWT `amr`.
--   3. export_my_account_data() — the caller's data as one JSON document,
--                                 per §4 "Export behavior" (raw imported
--                                 content and audit rows are not exported).
--   4. delete_my_account()      — hard delete of the caller's account,
--                                 every Profile it owns and everything they
--                                 own, then the Supabase Auth user.
--   5. audit_event guard        — audit rows stay immutable, with one
--                                 exception: account erasure may clear
--                                 actor_account_id of the erased account.
--
-- Historical records of OTHER accounts are never rewritten: if erasing the
-- caller would change another account's protected rows (a recipe version
-- they logged, a clinician target the caller set, …), the whole deletion
-- is rolled back with SQLSTATE 'P0409' (account_has_shared_records) and the
-- case is handled by support (DEFECT_REGISTER D-009).
--
-- No existing table, column, policy or grant is changed except the
-- audit_event trigger function.

-- ------------------------------------------------------------------
-- 1. account_consent
-- ------------------------------------------------------------------
create table account_consent (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null default auth.uid() references account (id) on delete cascade,
  document text not null check (document in ('terms', 'privacy')),
  version text not null check (version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  accepted_at timestamptz not null default now(),
  unique (account_id, document, version)
);

create index idx_account_consent_account on account_consent (account_id);

create function account_consent_force_fields()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'account_consent rows are append-only (id=%)', old.id;
  end if;
  new.account_id := auth.uid();
  new.accepted_at := now();
  return new;
end;
$$;

revoke all on function account_consent_force_fields() from public;

create trigger trg_account_consent_force_fields
  before insert or update on account_consent
  for each row execute function account_consent_force_fields();

alter table account_consent enable row level security;

create policy account_consent_select_own on account_consent
  for select to authenticated
  using (account_id = auth.uid());

create policy account_consent_insert_own on account_consent
  for insert to authenticated
  with check (account_id = auth.uid());

grant select, insert on account_consent to authenticated;

-- ------------------------------------------------------------------
-- 2. recent_authentication()
-- ------------------------------------------------------------------
-- Supabase access tokens carry `amr`: [{"method": "password", "timestamp":
-- <unix seconds>}, …]. The timestamp is when that sign-in happened and does
-- not move when the token is refreshed, so it measures a real re-entry of
-- credentials, unlike `iat`.
create function recent_authentication(p_max_age_seconds integer default 300)
returns boolean
language sql
stable
set search_path = public
as $$
  select coalesce(
    (
      select max((m ->> 'timestamp')::bigint)
      from jsonb_array_elements(
        case when jsonb_typeof(auth.jwt() -> 'amr') = 'array' then auth.jwt() -> 'amr' else '[]'::jsonb end
      ) as m
      where (m ->> 'timestamp') ~ '^[0-9]+$'
    ) >= extract(epoch from now())::bigint - greatest(p_max_age_seconds, 0),
    false
  );
$$;

revoke all on function recent_authentication(integer) from public;
grant execute on function recent_authentication(integer) to authenticated;

-- ------------------------------------------------------------------
-- 3. export_my_account_data()
-- ------------------------------------------------------------------
-- Profile-scoped tables, exported for every Profile the caller's Account
-- owns (adult and child; §4: child export is guardian-initiated, and the
-- owning Account is the child's guardian). Profiles the caller can only see
-- through another Account's grant are not the caller's data and are left out.
create function privacy_profile_tables()
returns text[]
language sql
immutable
as $$
  select array[
    'child_profile_extension', 'goal', 'nutrition_target', 'clinician_target', 'weight_measurement',
    'effective_target_snapshot', 'meal_log', 'meal_item', 'meal_plan', 'meal_plan_day', 'planned_meal',
    'planned_meal_item', 'planned_meal_item_skip', 'planned_actual_link', 'grocery_list', 'grocery_list_item',
    'grocery_list_item_source', 'grocery_manual_item', 'grocery_item_already_have',
    'grocery_item_shopping_adjustment', 'grocery_purchase', 'recipe_personalized_variant',
    'wearable_connection', 'activity', 'workout', 'sleep', 'recovery'
  ];
$$;

revoke all on function privacy_profile_tables() from public;

create function export_my_account_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_account uuid := auth.uid();
  v_profiles uuid[];
  v_recipes uuid[];
  v_table text;
  v_rows jsonb;
  v_profile_data jsonb := '{}'::jsonb;
  v_result jsonb;
begin
  if v_account is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if not recent_authentication(300) then
    raise exception 'reauthentication_required' using errcode = 'P0401';
  end if;

  select coalesce(array_agg(id), '{}') into v_profiles from profile where account_id = v_account;
  select coalesce(array_agg(id), '{}') into v_recipes
  from recipe where created_by_account_id = v_account or created_by_profile_id = any(v_profiles);

  foreach v_table in array privacy_profile_tables() loop
    execute format('select coalesce(jsonb_agg(to_jsonb(t)), ''[]''::jsonb) from %I t where t.profile_id = any($1)', v_table)
      into v_rows using v_profiles;
    v_profile_data := v_profile_data || jsonb_build_object(v_table, v_rows);
  end loop;

  v_result := jsonb_build_object(
    'format', 'myrecipebook-account-export',
    'format_version', 1,
    'exported_at', now(),
    'account', (select to_jsonb(a) from account a where a.id = v_account),
    'auth_identities', (select coalesce(jsonb_agg(to_jsonb(i)), '[]') from auth_identity i where i.account_id = v_account),
    'device_sessions', (
      select coalesce(jsonb_agg(to_jsonb(d) - 'supabase_session_reference'), '[]')
      from device_session d where d.account_id = v_account
    ),
    'consents', (select coalesce(jsonb_agg(to_jsonb(c) order by c.accepted_at), '[]') from account_consent c where c.account_id = v_account),
    'profiles', (select coalesce(jsonb_agg(to_jsonb(p) order by p.created_at), '[]') from profile p where p.id = any(v_profiles)),
    'guardian_authorizations', (
      select coalesce(jsonb_agg(to_jsonb(g)), '[]') from guardian_authorization g
      where g.child_profile_id = any(v_profiles) or g.guardian_account_id = v_account
    ),
    'recipes', (select coalesce(jsonb_agg(to_jsonb(r)), '[]') from recipe r where r.id = any(v_recipes)),
    'recipe_versions', (select coalesce(jsonb_agg(to_jsonb(v)), '[]') from recipe_version v where v.recipe_id = any(v_recipes)),
    'recipe_ingredients', (
      select coalesce(jsonb_agg(to_jsonb(i)), '[]') from recipe_ingredient i
      join recipe_version v on v.id = i.recipe_version_id where v.recipe_id = any(v_recipes)
    ),
    'recipe_instructions', (
      select coalesce(jsonb_agg(to_jsonb(i)), '[]') from recipe_instruction i
      join recipe_version v on v.id = i.recipe_version_id where v.recipe_id = any(v_recipes)
    ),
    'profile_data', v_profile_data
  );
  return v_result;
end;
$$;

revoke all on function export_my_account_data() from public;
grant execute on function export_my_account_data() to authenticated;

-- ------------------------------------------------------------------
-- 5. audit_event guard (before 4, which relies on it)
-- ------------------------------------------------------------------
create function audit_event_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE'
     and old.actor_account_id is not null
     and new.actor_account_id is null
     and old.actor_account_id::text = current_setting('app.erasing_account_id', true)
     and (to_jsonb(new) - 'actor_account_id') = (to_jsonb(old) - 'actor_account_id') then
    return new;
  end if;
  raise exception '% rows are append-only (id=%)', tg_table_name, coalesce(old.id, new.id);
end;
$$;

revoke all on function audit_event_guard() from public;

-- Same trigger, now calling the guard (replaced in place, nothing dropped).
create or replace trigger trg_audit_event_prevent_mutation
  before update or delete on audit_event
  for each row execute function audit_event_guard();

-- ------------------------------------------------------------------
-- 4. delete_my_account()
-- ------------------------------------------------------------------
create function delete_my_account()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account uuid := auth.uid();
  v_profiles uuid[];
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

  select coalesce(array_agg(id), '{}') into v_profiles from profile where account_id = v_account;

  begin
    -- Everything recorded on the caller's own Profiles.
    foreach v_table in array v_tables loop
      execute format('delete from %I where profile_id = any($1)', v_table) using v_profiles;
    end loop;
    delete from guardian_authorization where child_profile_id = any(v_profiles);

    -- The caller's recipes (versions, ingredients and instructions cascade).
    -- A recipe another Account has logged or planned is that Account's
    -- history: the RESTRICT foreign key stops the deletion (P0409 below).
    delete from recipe where created_by_account_id = v_account or created_by_profile_id = any(v_profiles);

    -- Raw imported content (33 §4: purged on account deletion).
    delete from import_job where requested_by_account_id = v_account or requested_by_profile_id = any(v_profiles);

    -- Access the caller held to other Accounts' children.
    delete from guardian_authorization
    where guardian_account_id = v_account or granted_by_account_id = v_account or revoked_by_account_id = v_account;

    -- Audit rows stay; only the actor reference to this Account is cleared.
    perform set_config('app.erasing_account_id', v_account::text, true);
    update audit_event set actor_account_id = null where actor_account_id = v_account;
    perform set_config('app.erasing_account_id', '', true);

    delete from profile where id = any(v_profiles);
    delete from account where id = v_account;   -- auth_identity, device_session, consents, roles cascade
  exception
    when foreign_key_violation or raise_exception or check_violation then
      raise exception 'account_has_shared_records' using errcode = 'P0409';
  end;

  -- The Supabase Auth user (and its identities): signs the user out everywhere.
  delete from auth.users where id = v_account;
end;
$$;

revoke all on function delete_my_account() from public;
grant execute on function delete_my_account() to authenticated;
