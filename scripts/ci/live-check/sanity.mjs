// Live verification sweep — nutrition sanity bounds (nutrition-validator).
//
// These are PLAUSIBILITY checks on numbers the DEV API already calculated.
// They change no nutrition policy: nothing is recalculated, estimated or
// matched here, and a failed bound is reported, never corrected.
//
// Sources for the bounds:
//   - Atwater general factors (protein 4, carbohydrate 4, fat 9 kcal/g;
//     FAO Food and Nutrition Paper 77, 2003). USDA SR Legacy energy uses
//     food-specific factors and fibre handling, so the macro-derived energy
//     may differ from the stated energy; the tolerance is wide (35 %).
//   - A single home-recipe serving above 2,500 kcal, 250 g of one macronutrient
//     or 10,000 mg sodium (about 4x the WHO adult daily sodium limit of
//     2,000 mg) is implausible and points to a unit or serving error.
//   - One ingredient line above 5 kg is implausible for a household recipe.
//   - per serving x servings must equal the whole recipe (engine division).

export const BOUNDS = Object.freeze({
  maxKcalPerServing: 2500,
  maxMacroGramsPerServing: 250,
  maxSodiumMgPerServing: 10000,
  maxIngredientGrams: 5000,
  atwaterTolerance: 0.35,
  atwaterMinKcal: 50,
  perServingTolerance: 0.01,
});

const val = (summary, field) => {
  const v = summary?.[field]?.value;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};

/**
 * Checks one recipe nutrition response (GET /recipes/:id/nutrition).
 * Returns { ok, checks: [{ name, ok, detail }], figures }. `ok` is false when
 * a bound is broken or the chain produced no calculated ingredient at all.
 */
export function checkRecipeNutrition(body, bounds = BOUNDS) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });
  const per = body?.per_serving?.summary ?? null;
  const whole = body?.whole_recipe?.summary ?? null;
  const servings = body?.per_serving?.servings ?? null;
  const calculated = Number(body?.calculated_ingredient_count ?? 0);
  const total = Number(body?.ingredient_count ?? 0);

  add('at least one ingredient calculated', calculated >= 1, `${calculated}/${total}`);

  const kcal = val(per, 'energy_kcal');
  const protein = val(per, 'protein_g');
  const carbs = val(per, 'carbohydrate_g');
  const fat = val(per, 'fat_g');
  add('energy per serving present', kcal !== null, kcal === null ? 'null' : `${round(kcal)} kcal`);
  if (kcal !== null) add('energy per serving within 0..max', kcal > 0 && kcal <= bounds.maxKcalPerServing, `${round(kcal)} kcal (max ${bounds.maxKcalPerServing})`);
  for (const [name, v] of [['protein', protein], ['carbohydrate', carbs], ['fat', fat]]) {
    if (v !== null) add(`${name} per serving within 0..max`, v >= 0 && v <= bounds.maxMacroGramsPerServing, `${round(v)} g`);
  }
  if (kcal !== null && protein !== null && carbs !== null && fat !== null && kcal >= bounds.atwaterMinKcal) {
    const atwater = 4 * protein + 4 * carbs + 9 * fat;
    const diff = Math.abs(atwater - kcal) / kcal;
    add('macros agree with energy (Atwater)', diff <= bounds.atwaterTolerance, `macro-derived ${round(atwater)} vs ${round(kcal)} kcal (${Math.round(diff * 100)} %)`);
  }
  const sodium = (body?.per_serving?.nutrients ?? []).find((n) => n.nutrient_key === 'sodium')?.value;
  if (typeof sodium === 'number') add('sodium per serving within max', sodium >= 0 && sodium <= bounds.maxSodiumMgPerServing, `${round(sodium)} mg`);

  const wholeKcal = val(whole, 'energy_kcal');
  if (kcal !== null && wholeKcal !== null && typeof servings === 'number' && servings > 0) {
    const expected = wholeKcal / servings;
    const diff = expected === 0 ? Math.abs(kcal) : Math.abs(kcal - expected) / expected;
    add('per serving = whole recipe / servings', diff <= bounds.perServingTolerance, `${round(kcal)} vs ${round(expected)}`);
  }

  for (const [i, ing] of (body?.ingredients ?? []).entries()) {
    if (ing?.nutrition_status !== 'calculated') continue;
    const q = ing.calculation?.normalized_quantity;
    if (q && q.unit === 'g' && typeof q.quantity === 'number') {
      if (!(q.quantity > 0 && q.quantity <= bounds.maxIngredientGrams)) add(`ingredient ${i + 1} grams within 0..max`, false, `${round(q.quantity)} g`);
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
    figures: { kcal, protein, carbs, fat, servings, calculated, total, coverage: per?.energy_kcal?.coverage ?? null },
  };
}

/** Parses a page-stated calorie text ("320 calories", "320 kcal") for an informational comparison only. */
export function statedKcal(sourceNutrition) {
  const entry = sourceNutrition?.values?.find((v) => v.field === 'calories');
  if (!entry) return null;
  const m = /([0-9]+(?:\.[0-9]+)?)/.exec(String(entry.text).replace(/,/g, ''));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export const round = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);
