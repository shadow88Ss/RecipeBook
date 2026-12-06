import { KNOWN_ACCESS_SCOPES } from '../api/contracts/profile';
import { t } from '../i18n';

/** Display label for the access_scope the API returned. Display only — never a permission check. */
export function scopeLabel(scope: string): string {
  return (KNOWN_ACCESS_SCOPES as readonly string[]).includes(scope) ? t(`scope.${scope as (typeof KNOWN_ACCESS_SCOPES)[number]}`) : t('scope.unknown', { scope });
}

/**
 * Scopes the API documents as allowed to log meals (docs/30_API.md §7:
 * full_management, pediatric_weight_management; view_only is read-only).
 * Hides write UI only — the server still decides every request, and an
 * unknown scope gets no write UI.
 */
const MEAL_LOGGING_SCOPES: readonly string[] = ['full_management', 'pediatric_weight_management'];

export function canLogMeals(scope: string): boolean {
  return MEAL_LOGGING_SCOPES.includes(scope);
}

/**
 * Scopes the API documents as allowed to record grocery shopping state
 * (docs/30_API.md §24: full_management, pediatric_weight_management; view_only
 * is read-only). Hides write UI only — the server still decides.
 */
const SHOPPING_WRITE_SCOPES: readonly string[] = ['full_management', 'pediatric_weight_management'];

export function canRecordShopping(scope: string): boolean {
  return SHOPPING_WRITE_SCOPES.includes(scope);
}

/**
 * Scopes the API documents as allowed to create and edit recipes
 * (docs/30_API.md §17: full_management only; view_only and
 * pediatric_weight_management read). Hides write UI only — the server decides.
 */
const RECIPE_WRITE_SCOPES: readonly string[] = ['full_management'];

export function canManageRecipes(scope: string): boolean {
  return RECIPE_WRITE_SCOPES.includes(scope);
}

/**
 * Scopes the API documents as allowed to write meal plans (docs/30_API.md
 * §21: full_management, pediatric_weight_management; view_only reads). Hides
 * write UI only — the server decides.
 */
const PLAN_WRITE_SCOPES: readonly string[] = ['full_management', 'pediatric_weight_management'];

export function canPlanMeals(scope: string): boolean {
  return PLAN_WRITE_SCOPES.includes(scope);
}

/**
 * Privacy P2 — whether to offer "Delete this profile". Only the owning Account
 * may delete a Profile (docs/30_API.md §34). The app does not keep account ids,
 * so this is a display hint from what it does see: an adult Profile is shown
 * with full_management only to its owner (profile_access_scope), so an adult
 * Profile with any other scope is never the caller's. For a child Profile the
 * scope comes from a guardian grant and says nothing about ownership, so the
 * action is offered and the server answers 403/404 for a non-owner.
 */
export function mayOfferProfileDeletion(
  profile: { id: string; is_child: boolean; access_scope: string },
  profiles: readonly { id: string; is_child: boolean; access_scope: string }[] = [],
): boolean {
  if (profile.is_child) return true;
  if (profile.access_scope !== 'full_management') return false;
  // The server refuses the account's last adult profile (422, use account
  // deletion instead), so don't offer it when no other owned adult remains.
  return profiles.some((p) => p.id !== profile.id && !p.is_child && p.access_scope === 'full_management');
}
