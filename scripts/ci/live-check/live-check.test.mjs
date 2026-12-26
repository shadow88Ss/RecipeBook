// node --test scripts/ci/live-check — offline checks of the live sweep's
// pure parts: nutrition sanity bounds and the app-equivalent save body.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRecipeNutrition, statedKcal } from './sanity.mjs';
import { saveBodyFromDraft } from './draftBody.mjs';

const s = (kcal, p, c, f) => ({
  energy_kcal: { value: kcal, coverage: 'complete' },
  protein_g: { value: p },
  carbohydrate_g: { value: c },
  fat_g: { value: f },
});
const body = (per, whole, servings = 4, extra = {}) => ({
  ingredient_count: 5,
  calculated_ingredient_count: 4,
  per_serving: { servings, summary: per, nutrients: [{ nutrient_key: 'sodium', value: 600 }] },
  whole_recipe: { summary: whole },
  ingredients: [{ nutrition_status: 'calculated', calculation: { normalized_quantity: { quantity: 200, unit: 'g' } } }],
  ...extra,
});

test('a plausible recipe passes every bound', () => {
  const r = checkRecipeNutrition(body(s(400, 20, 40, 18), s(1600, 80, 160, 72)));
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(r.figures.kcal, 400);
});

test('no calculated ingredient fails (13B chain not proven)', () => {
  const r = checkRecipeNutrition({ ...body(s(null, null, null, null), s(null, null, null, null)), calculated_ingredient_count: 0 });
  assert.equal(r.ok, false);
  assert.ok(r.checks.find((c) => c.name === 'at least one ingredient calculated' && !c.ok));
  assert.ok(r.checks.find((c) => c.name === 'energy per serving present' && !c.ok));
});

test('an implausible serving (unit error) fails', () => {
  const r = checkRecipeNutrition(body(s(9000, 20, 40, 18), s(36000, 80, 160, 72)));
  assert.equal(r.ok, false);
  assert.ok(r.checks.find((c) => c.name.startsWith('energy per serving within') && !c.ok));
});

test('macros far from energy fail the Atwater check; within 35 % passes', () => {
  assert.equal(checkRecipeNutrition(body(s(400, 60, 60, 30), s(1600, 240, 240, 120))).ok, false); // 750 kcal from macros
  assert.equal(checkRecipeNutrition(body(s(400, 20, 50, 20), s(1600, 80, 200, 80))).ok, true); // 460 kcal, 15 %
});

test('per serving must equal whole / servings', () => {
  assert.equal(checkRecipeNutrition(body(s(400, 20, 40, 18), s(2000, 80, 160, 72))).ok, false);
});

test('an ingredient above 5 kg fails; sodium above 10 g fails', () => {
  const heavy = body(s(400, 20, 40, 18), s(1600, 80, 160, 72));
  heavy.ingredients = [{ nutrition_status: 'calculated', calculation: { normalized_quantity: { quantity: 12000, unit: 'g' } } }];
  assert.equal(checkRecipeNutrition(heavy).ok, false);
  const salty = body(s(400, 20, 40, 18), s(1600, 80, 160, 72));
  salty.per_serving.nutrients = [{ nutrient_key: 'sodium', value: 25000 }];
  assert.equal(checkRecipeNutrition(salty).ok, false);
});

test('page-stated calories parse for information only', () => {
  assert.equal(statedKcal({ values: [{ field: 'calories', text: '1,250 kcal' }] }), 1250);
  assert.equal(statedKcal({ values: [{ field: 'fatContent', text: '3 g' }] }), null);
  assert.equal(statedKcal(null), null);
});

test('save body equals what the app sends for an unchanged draft', () => {
  const draft = {
    title: ' Pancakes ',
    description: '',
    servings: null,
    instructions: ['Mix.', ' Cook. '],
    ingredients: [
      { text: '2 cups flour', quantity: 2, unit: 'cup', suggestion: { food_id: 'f1', name: 'Flour', confidence: 0.95, auto: true, amount: { quantity: 2, serving_id: 's1' } } },
      { text: '1 cup milk', quantity: 1, unit: 'cup', suggestion: { food_id: 'f2', name: 'Milk', confidence: 0.9, auto: true, amount: { quantity: 240, unit: 'ml' } } },
      { text: '1 pinch salt', quantity: 1, suggestion: { food_id: 'f3', name: 'Salt', confidence: 0.6, auto: false, amount: null } },
      { text: 'butter, to serve' },
      { text: '3 eggs', quantity: 3, suggestion: { food_id: 'f4', name: 'Egg', confidence: 0.97, auto: true, amount: null } },
    ],
  };
  assert.deepEqual(saveBodyFromDraft(draft, 4), {
    title: 'Pancakes',
    description: null,
    servings: 4,
    instructions: ['Mix.', 'Cook.'],
    ingredients: [
      { text: '2 cups flour', food_id: 'f1', quantity: 2, serving_id: 's1' },
      { text: '1 cup milk', food_id: 'f2', quantity: 240, unit: 'ml' },
      { text: '1 pinch salt', quantity: 1, suggested_food_id: 'f3', suggestion_confidence: 0.6 },
      { text: 'butter, to serve' },
      // auto without a calculable amount is NOT pre-linked (same as the app)
      { text: '3 eggs', quantity: 3, suggested_food_id: 'f4', suggestion_confidence: 0.97 },
    ],
  });
});
