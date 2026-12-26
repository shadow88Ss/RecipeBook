// Live verification sweep — the body the app sends when the user saves an
// imported draft WITHOUT changes (mirror of mobile/src/features/recipes/
// draft.ts: draftFromImport -> toRecipeWrite). An automatic match with a
// calculable amount is confirmed (food_id + amount); any other suggestion is
// sent unconfirmed (suggested_food_id + confidence); amounts the server read
// with certainty (quantity, unit) are kept. Nothing is decided here.
export function amountFromSuggestion(a) {
  if (!a) return null;
  if (a.serving_id) return { quantity: a.quantity, serving_id: a.serving_id };
  if (a.unit) return { quantity: a.quantity, unit: a.unit };
  return null;
}
export function saveBodyFromDraft(draft, fallbackServings) {
  const ingredients = draft.ingredients.map((i) => {
    const out = { text: i.text.trim() };
    const s = i.suggestion;
    const sAmount = amountFromSuggestion(s?.amount);
    if (s && s.auto && sAmount) {
      out.food_id = s.food_id;
      out.quantity = sAmount.quantity;
      if (sAmount.unit) out.unit = sAmount.unit;
      if (sAmount.serving_id) out.serving_id = sAmount.serving_id;
      return out;
    }
    if (i.quantity !== undefined) {
      out.quantity = i.quantity;
      if (i.unit) out.unit = i.unit;
    }
    if (s) {
      out.suggested_food_id = s.food_id;
      out.suggestion_confidence = s.confidence;
    }
    return out;
  });
  return {
    title: draft.title.trim(),
    description: (draft.description ?? '').trim() || null,
    servings: draft.servings ?? fallbackServings,
    ingredients,
    instructions: draft.instructions.map((s) => s.trim()).filter(Boolean),
  };
}

