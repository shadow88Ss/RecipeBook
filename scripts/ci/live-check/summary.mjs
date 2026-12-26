// Live verification sweep — job summary rendering.
//
// The summary is Markdown shown on github.com. Some values come from third
// parties (recipe pages: hosts, yield text; API error codes), so every
// dynamic value goes through mdEscape: control characters and newlines are
// flattened, the text is capped, and every Markdown/HTML-significant
// character is backslash-escaped (no links, images, HTML, tables breaking
// out of their cell, autolinks or mentions can be injected).

export const MAX_CELL = 160;
export const MAX_FINDING = 300;
export const MAX_FINDINGS = 30;

const SPECIAL = /[\\`*_{}[\]()<>#+\-.!|~&@:="'$^%]/g;

/** Plain text, safe inside a Markdown table cell or list item. */
export function mdEscape(value, max = MAX_CELL) {
  let s = String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(s);
  if (chars.length > max) s = chars.slice(0, Math.max(0, max - 1)).join('') + '…';
  return s.replace(SPECIAL, (c) => `\\${c}`);
}

/**
 * state: { api, overall: 'PASS'|'FAIL'|'SKIPPED', rows: [{step,result,detail}],
 *          recipeRows: [...], findings: [string], cleanup: [string], now }
 */
export function buildSummary(state) {
  const e = (v) => mdEscape(v);
  const lines = [];
  lines.push('## DEV live verification sweep', '');
  lines.push(`API: ${e(state.api)} · run at ${e(state.now ?? new Date().toISOString())} · overall: **${e(state.overall)}**`, '');
  if (state.rows?.length) {
    lines.push('| Step | Result | Detail |', '|---|---|---|');
    for (const r of state.rows) lines.push(`| ${e(r.step)} | ${e(r.result)} | ${e(r.detail)} |`);
  }
  if (state.recipeRows?.length) {
    lines.push('', '### Recipes', '');
    lines.push('| Host | Import | Saved | Ingredients (auto / suggested / none) | Calculated | kcal/serving | P / C / F g | Page kcal | Sanity |', '|---|---|---|---|---|---|---|---|---|');
    for (const r of state.recipeRows) {
      lines.push(`| ${[r.host, r.import, r.saved, r.lines, r.calculated, r.kcal, r.macros, r.page, r.sanity].map(e).join(' | ')} |`);
    }
  }
  if (state.cleanup?.length) {
    lines.push('', '### Clean-up', '');
    for (const c of state.cleanup) lines.push(`- ${mdEscape(c, MAX_FINDING)}`);
  }
  if (state.findings?.length) {
    lines.push('', '### Findings', '');
    for (const f of state.findings.slice(0, MAX_FINDINGS)) lines.push(`- ${mdEscape(f, MAX_FINDING)}`);
    if (state.findings.length > MAX_FINDINGS) lines.push(`- … ${state.findings.length - MAX_FINDINGS} more (see the job log)`);
  }
  lines.push('', 'Dedicated DEV test account (environment `live-check`); no personal data in this summary. Evidence level: DEV.');
  return lines.join('\n') + '\n';
}
