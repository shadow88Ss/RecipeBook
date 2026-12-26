// Live verification sweep — clean-up of what the sweep creates on the
// dedicated DEV test account. The account itself is never deleted.
//
// Removal routes that exist in the API (api/src, 2026-12-26):
//   - meal plan: PATCH /meal-plans/:id { status } — draft/active -> cancelled
//     -> archived; completed -> archived (mealPlan.service.ts TRANSITIONS).
// No delete or archive route exists for:
//   - recipe (recipe.service.ts: "There is no DELETE"; 10_Recipe_Library.md
//     not available), recipe import, grocery list (stays with its plan).
// Those are counted and reported, never removed by another means. Every
// object the sweep creates carries the MARKER in its title/name, so later
// runs can find leftovers.

export const MARKER = '[live-check]';
export const TITLE_MAX = 200;

export const markTitle = (title, max = TITLE_MAX) => {
  const t = `${MARKER} ${String(title ?? '').trim()}`.trim();
  return t.length > max ? t.slice(0, max).trimEnd() : t;
};
export const hasMarker = (t) => typeof t === 'string' && t.startsWith(MARKER + ' ');

/** Dependents first: a grocery list hangs off a plan, a plan references recipes, a recipe comes from an import. */
export const CLEANUP_ORDER = Object.freeze(['grocery_list', 'meal_plan', 'recipe', 'recipe_import']);

export const NO_REMOVAL_ROUTE = Object.freeze({
  grocery_list: 'no delete route in the API; stays attached to its archived plan',
  recipe: 'no delete or archive route in the API',
  recipe_import: 'no delete route in the API',
});

const ARCHIVE_PATH = Object.freeze({
  draft: ['cancelled', 'archived'],
  active: ['cancelled', 'archived'],
  completed: ['archived'],
  cancelled: ['archived'],
  archived: [],
});

export function createRegistry() {
  const items = [];
  return {
    items,
    add(kind, id, extra = {}) {
      if (!CLEANUP_ORDER.includes(kind)) throw new Error(`unknown kind ${kind}`);
      if (id) items.push({ kind, id, seq: items.length, ...extra });
    },
  };
}

/** Removal order: by CLEANUP_ORDER, newest first within a kind. */
export function orderForCleanup(items) {
  return [...items].sort((a, b) => CLEANUP_ORDER.indexOf(a.kind) - CLEANUP_ORDER.indexOf(b.kind) || b.seq - a.seq);
}

/** api(method, path, body) -> { status, json }. */
export async function archiveMealPlan(api, base, id, knownStatus) {
  let status = knownStatus;
  if (!status) {
    const r = await api('GET', `${base}/meal-plans/${id}`);
    if (r.status !== 200) return { ok: false, detail: `read HTTP ${r.status}` };
    status = r.json?.status;
  }
  const path = ARCHIVE_PATH[status];
  if (!path) return { ok: false, detail: 'unknown plan status' };
  for (const next of path) {
    const r = await api('PATCH', `${base}/meal-plans/${id}`, { status: next });
    if (r.status !== 200) return { ok: false, detail: `to ${next}: HTTP ${r.status}` };
  }
  return { ok: true, detail: path.length ? `${status} -> archived` : 'already archived' };
}

/** Removes (archives) what this run created; reports what has no route. Never throws. */
export async function cleanupCreated(api, base, registry, { isAborted = () => false } = {}) {
  const out = { archived: 0, failed: 0, skipped: 0, notRemovable: { grocery_list: 0, recipe: 0, recipe_import: 0 }, actions: [] };
  for (const item of orderForCleanup(registry.items)) {
    if (item.kind !== 'meal_plan') {
      out.notRemovable[item.kind] += 1;
      out.actions.push({ kind: item.kind, ok: null, detail: NO_REMOVAL_ROUTE[item.kind] });
      continue;
    }
    if (isAborted()) {
      out.skipped += 1;
      out.actions.push({ kind: item.kind, ok: false, detail: 'clean-up time ran out' });
      continue;
    }
    try {
      const r = await archiveMealPlan(api, base, item.id, item.status);
      if (r.ok) out.archived += 1;
      else out.failed += 1;
      out.actions.push({ kind: item.kind, ok: r.ok, detail: r.detail });
    } catch (err) {
      out.failed += 1;
      out.actions.push({ kind: item.kind, ok: false, detail: err?.name ?? 'error' });
    }
  }
  return out;
}

/** Follows cursor pagination (Page { data, pagination.nextCursor }). */
export async function listAll(api, path, { maxPages = 20 } = {}) {
  const all = [];
  let cursor = null;
  for (let i = 0; i < maxPages; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const r = await api('GET', `${path}${sep}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (r.status !== 200) throw Object.assign(new Error(`list HTTP ${r.status}`), { name: 'ListError' });
    all.push(...(r.json?.data ?? []));
    cursor = r.json?.pagination?.nextCursor ?? null;
    if (!cursor) break;
  }
  return all;
}

/** Leftovers of earlier runs, found by the marker: archives plans, counts recipes. */
export async function cleanupLeftovers(api, base) {
  const out = { plansArchived: 0, plansFailed: 0, plansAlreadyArchived: 0, recipesLeft: 0 };
  const plans = (await listAll(api, `${base}/meal-plans`)).filter((p) => hasMarker(p.name));
  for (const p of plans) {
    if (p.status === 'archived') {
      out.plansAlreadyArchived += 1;
      continue;
    }
    const r = await archiveMealPlan(api, base, p.id, p.status).catch(() => ({ ok: false }));
    if (r.ok) out.plansArchived += 1;
    else out.plansFailed += 1;
  }
  const recipes = await listAll(api, `${base}/recipes?q=${encodeURIComponent(MARKER)}`);
  out.recipesLeft = recipes.filter((r) => hasMarker(r.title)).length;
  return out;
}
