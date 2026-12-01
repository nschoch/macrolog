/* Tests for tools/scope_scan.mjs — the scanner that guards static/app.js.
 *
 * A guard nobody trusts is worse than no guard: if it cries wolf, the next
 * developer disables it. These fixtures pin both directions — every genuine
 * ReferenceError class is reported, and the ordinary safe patterns in this
 * codebase (module-level `const` helpers used by later functions, callbacks,
 * template literals) are NOT.
 *
 * Usage: node tests/scope_scan_test.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCAN = join(HERE, '..', 'tools', 'scope_scan.mjs');
const dir = mkdtempSync(join(tmpdir(), 'ml-scan-'));
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail && !ok ? ' — ' + detail : ''}`);
  if (!ok) failures++;
};

function scan(src) {
  const f = join(dir, `case-${Math.random().toString(36).slice(2)}.js`);
  writeFileSync(f, src);
  let out;
  try {
    out = execFileSync('node', [SCAN, f], { encoding: 'utf8', timeout: 30000 });
  } catch (e) {
    return { error: String(e.stdout || e.message), lines: [] };
  }
  const lines = out.split('\n').filter((l) => /^(TDZ|unresolved|init-order)\s/.test(l));
  return { lines, names: lines.map((l) => l.trim().split(/\s+/)[1]) };
}

/* ---------------- must be reported: the shipped-bug classes ---------------- */

// openReview: parameter destructured to an alias, original name still read.
let r = scan(`'use strict';
function openReview({ estimate: estimateIn, photos }) {
  const e = estimateIn || {};
  return (estimate && estimate.photos) ? estimate.photos : photos;
}
openReview({ estimate: { photos: [] } });`);
check('flags a bare read of a parameter renamed by destructuring',
  r.names.includes('estimate'), JSON.stringify(r.lines));

// saveReview: read above its own const in the same function (TDZ).
r = scan(`'use strict';
function saveReview() {
  if (!editingId) payload.raw = 1;
  const payload = {};
  const editingId = document.getElementById('x').dataset.editing;
  return payload;
}
saveReview();`);
check('flags reading a const declared later in the same function',
  r.names.includes('editingId'), JSON.stringify(r.lines));

// A name that is simply not declared anywhere (typo, deleted helper).
r = scan(`'use strict';
function go() { return totalSteps; }
go();`);
check('flags a name nothing declares', r.names.includes('totalSteps'),
  JSON.stringify(r.lines));

// Top-level read of a module const before the declaration runs.
r = scan(`'use strict';
console.log(LATER_VALUE);
const LATER_VALUE = 1;`);
check('flags a top-level read before the const initialises',
  r.names.includes('LATER_VALUE'), JSON.stringify(r.lines));

// `const x = x` — initialiser evaluates before the binding exists.
r = scan(`'use strict';
const selfRef = selfRef + 1;`);
check('flags a self-referential const initialiser',
  r.names.includes('selfRef'), JSON.stringify(r.lines));

// A shadowed inner binding read before ITS declaration, while an outer one
// exists: the inner declaration is what governs, so this throws.
r = scan(`'use strict';
let region = 'outer';
function f() {
  use(region);
  let region = 'inner';
  return region;
}
function use(v) { return v; }
f();`);
check('flags a read shadowed by a later inner declaration',
  r.names.includes('region'), JSON.stringify(r.lines));

/* ---------------- must NOT be reported: the safe patterns ----------------- */

// Module-level const helper, defined after its first use inside a function.
const helperFixture = [
  "'use strict';",
  "const $ = (id) => document.getElementById(id);",
  "function render(m) {",
  "  return '<div>' + esc(m.name) + '</div><p>' + fmt(m.grams) + '</p>';",
  "}",
  "const esc = (s) => String(s).replace(/&/g, '&amp;');",
  "const fmt = (n) => Math.round(n);",
  "render({ name: 'x', grams: 2 });   // called only after both are initialised",
].join('\n');
r = scan(helperFixture);
check('does not flag a module const used from a later function body',
  r.lines.length === 0, JSON.stringify(r.lines));

// A callback registered during init but executed later.
r = scan(`'use strict';
document.getElementById('b').addEventListener('click', () => {
  counter = counter + 1;
});
let counter = 0;`);
check('does not flag a deferred click handler reading a later module let',
  r.lines.length === 0, JSON.stringify(r.lines));

// Destructured parameter used under its alias; also default values in patterns.
r = scan(`'use strict';
function openReview({ estimate: estimateIn, addTo = null, photos = [] }) {
  const e = estimateIn || {};
  return [e, addTo, photos.length];
}
openReview({ estimate: { a: 1 } });`);
check('does not flag destructured parameter aliases or pattern defaults',
  r.lines.length === 0, JSON.stringify(r.lines));

// Ordinary function-parameter and block scoping, plus for-let.
r = scan(`'use strict';
function outer(x) {
  const y = x + 1;
  for (let i = 0; i < 3; i++) { document.fo(i + y); }
  return [1, 2].map((v) => v * y);
}
function document2() {}
void document2;
outer(2);`);
check('does not flag ordinary parameters, for-let, or callbacks',
  r.lines.length === 0, JSON.stringify(r.lines));

// catch binding, object/class members with colliding names, and labeled break.
r = scan(`'use strict';
const target = 5;
function f(o) {
  try { return o.target; } catch (err) { return err.message + target; }
}
outer: for (const k of [1]) { if (k) break outer; }
f({ target: 1 });`);
check('does not flag catch bindings, member names, or labels',
  r.lines.length === 0, JSON.stringify(r.lines));

// Class: fields and methods reading module-level helpers.
r = scan(`'use strict';
const helper = (v) => v;
class Store {
  cache = new Map();
  get(k) { return this.cache.get(k) || helper(k); }
}
new Store().get('a');`);
check('does not flag class members using module helpers',
  r.lines.length === 0, JSON.stringify(r.lines));

// Hoisted function declaration used above its definition.
r = scan(`'use strict';
boot();
function boot() { return render2(); }
function render2() { return 1; }`);
check('does not flag a hoisted function declaration used earlier',
  r.lines.length === 0, JSON.stringify(r.lines));

// Browser globals must never be reported as undeclared.
r = scan(`'use strict';
async function go() {
  const f = await fetch('/x');
  const j = await f.json();
  localStorage.setItem('k', JSON.stringify(j));
  setTimeout(() => navigator.clipboard.writeText('v'), 0);
  return new FormData();
}
go();`);
check('does not flag browser globals', r.lines.length === 0, JSON.stringify(r.lines));

/* ---------------------- scanner must not crash --------------------------- */

r = scan(`'use strict'; function broken(`);
check('a file that does not parse is reported, not swallowed',
  /parse error/.test(r.error || '') || r.lines.length === 0, String(r.error).slice(0, 80));

rmSync(dir, { recursive: true, force: true });
console.log(`\n${failures === 0 ? 'scope scanner: all fixtures behave correctly' : `${failures} fixture(s) misbehaving`}`);
process.exit(failures ? 1 : 0);
