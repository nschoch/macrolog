#!/usr/bin/env node
/*
 * Reference-resolution scan for one JS file. Used by tests/appjs_guard_test.py
 * to catch ReferenceErrors that `node --check` cannot see: it checks syntax,
 * never name resolution.
 *
 * Reports, per identifier READ:
 *   unresolved   no scope in the file declares the name      -> "x is not defined"
 *   TDZ          read before its `const`/`let` binding exists -> "Cannot access 'x' before initialization"
 * Both abort the handler that hits them, silently killing a UI flow: no toast,
 * no server error, nothing in the Python API suite.
 *
 * Why this exists: the app ships un-bundled, no build step, no linter. Two such
 * regressions shipped — `estimate` in openReview (the parameter is destructured
 * to the alias `estimateIn`, but the original name was still referenced) and
 * `editingId` in saveReview (read above its own `const`). A real browser run
 * was the only thing that noticed, and only on the one path it happened to tap.
 *
 * Design, and the reason for the two-pass structure:
 *   A single walk cannot decide "is this name declared in this scope?" without
 *   having seen the whole scope, so the first pass collects bindings per scope
 *   exactly as JS scopes them (function scope for `var`/params/named function
 *   declarations, block scope for `const`/`let`), and only the second pass
 *   resolves reads. That is what keeps this free of false positives on a
 *   2,600-line file WITHOUT a name allowlist — an allowlist would hide the next
 *   bug that happened to reuse an allowlisted name.
 *   Forward references are judged by WHEN the reading code runs, not by name:
 *   code inside a function body or a template literal is DEFERRED (it runs
 *   after the whole script has evaluated), so a module-level `const` helper
 *   declared further down is already initialised by then. Code that runs during
 *   script initialisation is EAGER, and there the same forward reference is a
 *   genuine ReferenceError.
 *
 * Usage: node tools/scope_scan.mjs <file.js>
 * Exit 0 scanned (findings on stdout; the caller decides what is fatal)
 *      2 file does not parse   3 no JS parser available
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const acorn = await (async () => {
  // The vendored copy is tried FIRST: offline, deterministic, identical in CI
  // and on any dev box. `npm install` fails for reasons unrelated to this repo
  // (root-owned ~/.npm cache, an outbound firewall, no network), and a guard
  // that quietly reports "unavailable" has stopped guarding.
  const here = dirname(fileURLToPath(import.meta.url));
  try {
    return await import(pathToFileURL(join(here, 'vendor', 'acorn', 'acorn.mjs')).href);
  } catch {}
  // Fallback for a machine that already has acorn installed (e.g. a developer
  // refreshing the vendor copy). Never the primary path: see tools/vendor/README.md.

  for (const root of [join(here, '..'), process.cwd()]) {
    for (const name of ['acorn', 'acorn/dist/acorn.js']) {
      try { return await import(createRequire(join(root, 'x.js'))(name)); } catch {}
      try { return await import(name); } catch {}
    }
  }
  console.log('scanner unavailable: no parser found (expected tools/vendor/acorn/acorn.mjs)');
  process.exit(3);
})();

const file = process.argv[2];
const src = readFileSync(file, 'utf8');
let ast;
try {
  ast = acorn.parse(src, { ecmaVersion: 'latest', locations: true, sourceType: 'script' });
} catch (e) {
  console.log('parse error: ' + e.message);
  process.exit(2);
}

// Browser + JS intrinsics this file may read. Explicit on purpose: a typo'd
// global (`documnet`) must still be reported.
const GLOBALS = new Set([
  'window', 'document', 'console', 'navigator', 'location', 'history', 'self',
  'screen', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'localStorage',
  'sessionStorage', 'indexedDB', 'IDBKeyRange', 'caches', 'crypto', 'performance',
  'Math', 'JSON', 'Date', 'Number', 'String', 'Boolean', 'Object', 'Array',
  'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'Proxy', 'Reflect',
  'BigInt', 'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError',
  'URIError', 'EvalError', 'RegExp', 'Function', 'globalThis', 'Intl', 'Infinity',
  'NaN', 'undefined', 'URL', 'URLSearchParams', 'FormData', 'Blob', 'File',
  'FileList', 'FileReader', 'fetch', 'Headers', 'Request', 'Response',
  'AbortController', 'AbortSignal', 'XMLHttpRequest', 'EventSource',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask',
  'structuredClone', 'serviceWorker', 'ServiceWorker', 'ServiceWorkerRegistration',
  'Cache', 'BroadcastChannel', 'MessageChannel', 'MessagePort', 'Worker',
  'SharedWorker', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver',
  'PerformanceObserver', 'EventTarget', 'Event', 'CustomEvent', 'UIEvent',
  'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'TouchEvent', 'Touch',
  'TouchList', 'WheelEvent', 'FocusEvent', 'InputEvent', 'DragEvent', 'Node',
  'NodeList', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement',
  'HTMLSelectElement', 'HTMLCanvasElement', 'HTMLImageElement', 'HTMLAnchorElement',
  'HTMLDivElement', 'DOMParser', 'XMLSerializer', 'TextEncoder', 'TextDecoder',
  'Image', 'Audio', 'CSS', 'getComputedStyle', 'matchMedia', 'alert', 'confirm',
  'prompt', 'open', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI',
  'decodeURI', 'escape', 'unescape', 'isNaN', 'isFinite', 'parseInt', 'parseFloat',
  'atob', 'btoa', 'WebSocket', 'DOMException', 'Range', 'Selection', 'DataTransfer',
  'ClipboardItem', 'Geolocation', 'Notification',
]);

const isNode = (v) => v && typeof v === 'object' && typeof v.type === 'string';
function children(n) {
  const out = [];
  for (const k of Object.keys(n)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    const v = n[k];
    if (Array.isArray(v)) { for (const x of v) if (isNode(x)) out.push(x); }
    else if (isNode(v)) out.push(v);
  }
  return out;
}
const FN = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

// Every node that is a BINDING POSITION. Marked in one pass up front so a read
// check can never mistake a declared name for a reference, regardless of how it
// was reached.
const BIND = new WeakSet();
function markBindings(p) {
  if (!isNode(p)) return;
  BIND.add(p);
  switch (p.type) {
    case 'ObjectPattern':
      for (const pr of p.properties) {
        if (pr.type === 'RestElement') { markBindings(pr.argument); continue; }
        if (!(pr.key && pr.computed)) BIND.add(pr.key);   // computed key IS a read
        markBindings(pr.value);
      }
      return;
    case 'ArrayPattern': p.elements.forEach(markBindings); return;
    case 'RestElement': markBindings(p.argument); return;
    case 'AssignmentPattern': markBindings(p.left); return;   // p.right is a read
    case 'Property': markBindings(p.value); return;
    case 'Identifier': return;
  }
}
{
  const st = [ast];
  while (st.length) {
    const n = st.pop();
    if (!isNode(n)) continue;
    if (n.type === 'VariableDeclarator') markBindings(n.id);
    // FunctionDeclaration/FunctionExpression/ArrowFunctionExpression use
    // `params`; CatchClause uses `param`. Reading the wrong field silently
    // skipped marking every function parameter, so each one was then reported
    // as an undeclared global.
    if (Array.isArray(n.params)) n.params.forEach(markBindings);
    if (n.type === 'CatchClause' && n.param) markBindings(n.param);
    for (const c of children(n)) st.push(c);
  }
}

/* ----------------------------- scope building ---------------------------- */
// scope = { id, vars:Set (function-scoped: var, params, named fn/class decls),
//           lexical: Map name -> { node, kind, scopeId } (block-scoped) }
const issues = [];
const scopes = [];
let scopeSeq = 0;
const cur = () => scopes[scopes.length - 1];
const push = (isFn = false) => scopes.push({ id: ++scopeSeq, isFnOrProgram: isFn,
  vars: new Set(), lexical: new Map() });
const pop = () => scopes.pop();

const patternNames = (p, out = []) => {
  if (!isNode(p)) return out;
  switch (p.type) {
    case 'Identifier': out.push(p.name); break;
    case 'ObjectPattern':
      for (const pr of p.properties) patternNames(pr.type === 'RestElement' ? pr.argument : pr.value, out);
      break;
    case 'ArrayPattern': p.elements.forEach((e) => patternNames(e, out)); break;
    case 'RestElement': patternNames(p.argument, out); break;
    case 'AssignmentPattern': patternNames(p.left, out); break;
    case 'Property': patternNames(p.value, out); break;
  }
  return out;
};

// Visible from the first statement of this scope: named function/class
// declarations and `var`, hoisted through non-function statements only.
function hoist(nodes) {
  const s = cur();
  const st = (Array.isArray(nodes) ? nodes : [nodes]).slice();
  while (st.length) {
    const n = st.pop();
    if (!isNode(n)) continue;
    if (n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') {
      if (n.id) s.vars.add(n.id.name);
      continue;                                  // do not descend: its own scope
    }
    if (FN.has(n.type)) continue;                // params/body are a new scope
    if (n.type === 'VariableDeclaration') {
      // Both kinds are registered here so a name is *known to exist* in this
      // scope even before the walk reaches the statement. `var` is hoisted in
      // JS; `const`/`let` are not, but the position check in read() is what
      // turns a `let` read above its declaration into a TDZ finding. Registering
      // the name here is also what lets a block-scoped `let` shadow an outer
      // binding of the same name: without it the read resolves outward and a
      // real TDZ error goes unreported.
      for (const d of n.declarations) {
        patternNames(d.id).forEach((x) => {
          if (n.kind === 'var') s.vars.add(x);
          else if (!s.lexical.has(x)) s.lexical.set(x, { node: d, kind: n.kind });
        });
      }
    }
    for (const c of children(n)) st.push(c);
  }
}

const isScopeBody = (parent, key) =>
  (parent && (key === 'body' || key === 'consequent' || key === 'alternate'
    || key === 'finalizer' || key === 'init' || key === 'left'))
  || (!parent && key === 'body');

/* ------------------------------ the walker ------------------------------- */
// depth>0 while inside a function body / template literal: code that does NOT
// run during script initialisation.
let deferred = 0;

function resolve(name) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const s = scopes[i];
    if (s.lexical.has(name)) return { kind: s.lexical.get(name).kind,
      decl: s.lexical.get(name).node, at: s.id, i };
    if (s.vars.has(name)) return { kind: 'var', decl: null, at: s.id, i };
  }
  return null;
}

function read(node) {
  const name = node.name;
  if (name === 'undefined' || GLOBALS.has(name)) return;
  const r = resolve(name);
  if (!r) {
    issues.push({ kind: 'unresolved', name, line: node.loc.start.line });
    return;
  }
  if (r.kind === 'var' || r.kind === 'param' || r.kind === 'catch') return;
  if (r.decl && r.decl.start <= node.start) return;      // already initialised
  if (deferred > 0 && r.at !== cur().id) return;         // deferred read of an
  // outer binding: it runs after the script evaluated, so the binding exists.
  issues.push({ kind: 'TDZ', name, line: node.loc.start.line,
    decl: r.decl ? r.decl.loc.start.line : null,
    why: r.at === cur().id ? 'same block' : 'eager top-level read' });
}

function walk(node, parent, key, inFunctionScopeJustOpened) {
  if (!isNode(node)) return;

  // Binding positions are declarations, never reads.
  if (BIND.has(node)) {
    // Still descend: a default value inside a pattern IS a read.
    if (node.type === 'AssignmentPattern') walk(node.right, node, 'right');
    else if (node.type === 'ObjectPattern') {
      for (const pr of node.properties) {
        if (pr.type === 'RestElement') { walk(pr.argument, node, 'argument'); continue; }
        if (pr.key && pr.computed) walk(pr.key, node, 'key');
        walk(pr.value, node, 'value');
      }
    } else if (node.type === 'ArrayPattern') node.elements.forEach((e) => walk(e, node, 'elements'));
    else if (node.type === 'RestElement') walk(node.argument, node, 'argument');
    else if (node.type === 'Property') { if (pr_computed(node)) walk(node.key, node, 'key'); walk(node.value, node, 'value'); }
    return;
  }

  if (FN.has(node.type)) {
    // A named FUNCTION EXPRESSION binds its own name inside its body only.
    if (node.id && node.type !== 'FunctionDeclaration') cur().vars.add(node.id.name);
    push(true);                     // function scope: `var` lands here
    if (node.params) for (const p of node.params)
      patternNames(p).forEach((n) => bind(n, p, 'param'));
    hoist(node.body ? (node.body.type === 'BlockStatement' ? node.body.body : [node.body]) : []);
    deferred++;
    walk(node.body, node, 'body');
    deferred--;
    pop();
    return;
  }

  if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
    if (node.id) cur().vars.add(node.id.name);
    if (node.superClass) walk(node.superClass, node, 'superClass');
    deferred++;                       // member initialisers/bodies run later
    push();
    walk(node.body, node, 'body');
    pop();
    deferred--;
    return;
  }
  if (node.type === 'ClassBody') { walkList(node.body, node); return; }

  if (node.type === 'TemplateLiteral') {
    // `${}` evaluates with the literal: deferred inside a function, eager at
    // the top level, so no forced depth change here.
    for (const ex of node.expressions) walk(ex, node, 'expressions');
    return;
  }

  if (node.type === 'Program') { walkList(node.body, node); return; }
  if (node.type === 'BlockStatement' || node.type === 'StaticBlock') {
    push(); hoist(node.body); walkList(node.body, node); pop(); return;
  }

  if (node.type === 'ForStatement' || node.type === 'ForInStatement'
      || node.type === 'ForOfStatement') {
    push();                                   // per-iteration binding scope
    const head = node.init || node.left;
    if (head && head.type === 'VariableDeclaration')
      for (const d of head.declarations)
        patternNames(d.id).forEach((n) => bind(n, d, head.kind));
    for (const c of children(node)) walk(c, node, keyOf(node, c));
    pop();
    return;
  }
  if (node.type === 'CatchClause') {
    push();
    if (node.param) patternNames(node.param).forEach((n) => bind(n, node.param, 'catch'));
    walk(node.body, node, 'body');
    pop();
    return;
  }
  if (node.type === 'SwitchStatement') { push(); hoist(node.cases); walkList(node.cases, node); pop(); return; }
  if (node.type === 'SwitchCase') { push(); hoist(node.consequent); walkList(node.consequent, node);
    if (node.test) walk(node.test, node, 'test'); pop(); return; }

  if (node.type === 'VariableDeclaration') {
    // Initialisers are evaluated BEFORE the bindings of the same statement are
    // initialised, so `const x = x` is a real TDZ error. `var` is the exception:
    // it is hoisted and initialised to undefined, so `var x = x` just reads
    // undefined. Walk initialisers with this statement's own `const`/`let` names
    // hidden, so they resolve outward (or to nothing) instead of to themselves,
    // then bind them.
    const hidden = node.kind === 'var' ? [] : [];
    const hide = node.kind === 'var' ? [] :
      node.declarations.flatMap((d) => patternNames(d.id));
    if (hide.length) for (const n of hide) hidden.push(cur().lexical.get(n));
    for (const n of hide) cur().lexical.delete(n);
    for (const d of node.declarations) if (d.init) walk(d.init, node, 'init');
    hide.forEach((n, k) => { if (hidden[k]) cur().lexical.set(n, hidden[k]); });
    for (const d of node.declarations) {
      if (node.kind === 'var') patternNames(d.id).forEach((n) => findVarScope().vars.add(n));
      else patternNames(d.id).forEach((n) => bind(n, d, node.kind));
    }
    // Defaults inside a pattern (`const { a = compute() } = obj`) are reads too.
    for (const d of node.declarations) walkPatternDefaults(d.id, node);
    return;
  }


  if (node.type === 'Identifier') {
    const nonRef = parent && (
      (parent.type === 'MemberExpression' && parent.property === node && !parent.computed)
      || (parent.type === 'Property' && parent.key === node && !parent.computed)
      || (parent.type === 'MethodDefinition' && parent.key === node)
      || (parent.type === 'PropertyDefinition' && parent.key === node)
      || (parent.type === 'LabeledStatement' && parent.label === node)
      || ((parent.type === 'BreakStatement' || parent.type === 'ContinueStatement')
          && parent.label === node)
      || ((parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression'
           || parent.type === 'ClassDeclaration' || parent.type === 'ClassExpression')
          && parent.id === node)
      || (parent.type === 'MetaProperty')
    );
    if (!nonRef) read(node);
    return;
  }

  for (const c of children(node)) walk(c, node, keyOf(node, c));
}

function pr_computed(node) { return node.key && node.computed; }
function keyOf(parent, child) {
  for (const k of Object.keys(parent)) {
    if (k === 'loc' || k === 'start' || k === 'end') continue;
    const v = parent[k];
    if (v === child) return k;
    if (Array.isArray(v) && v.includes(child)) return k;
  }
  return null;
}
function bind(name, node, kind) {
  // `var` is function-scoped: it belongs to the nearest function/program
  // scope, not the block it was written in, or a later sibling block would
  // fail to see it.
  if (kind === 'var') { findVarScope().vars.add(name); return; }
  const s = cur();
  if (!s.lexical.has(name)) s.lexical.set(name, { node, kind });
}
function findVarScope() {
  for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].isFnOrProgram) return scopes[i];
  return scopes[0];
}
function walkPatternDefaults(p, owner) {
  if (!isNode(p)) return;
  switch (p.type) {
    case 'AssignmentPattern': walk(p.right, owner, 'right'); walkPatternDefaults(p.left, owner); return;
    case 'ObjectPattern':
      for (const pr of p.properties) {
        if (pr.type === 'RestElement') { walkPatternDefaults(pr.argument, owner); continue; }
        if (pr.key && pr.computed) walk(pr.key, owner, 'key');
        walkPatternDefaults(pr.value, owner);
      }
      return;
    case 'ArrayPattern': p.elements.forEach((e) => walkPatternDefaults(e, owner)); return;
    case 'RestElement': walkPatternDefaults(p.argument, owner); return;
    case 'Property': walkPatternDefaults(p.value, owner); return;
  }
}

function walkList(nodes, parent) { for (const n of nodes) walk(n, parent, null); }

/* --------------------------------- run ---------------------------------- */
// Pass 1 — bind the ENTIRE program scope before resolving a single read. A
// function defined near the top of app.js legitimately refers to a helper
// `const` a thousand lines below; if the program scope were filled in
// statement-by-statement as the walk passed each one, that forward reference
// had nothing to resolve against yet and was misreported as an undeclared
// global — 2,000 false positives, and the guard would have been switched off
// within a day. Block scopes nested inside functions are still filled as the
// walk enters them, which is correct: JS binds those at block entry, and a
// read reaching the outer scope finds it by name there.
push(true);
hoist(ast.body);
{
  const st = ast.body.slice();
  while (st.length) {
    const n = st.pop();
    if (!isNode(n)) continue;
    if (n.type === 'FunctionDeclaration') { cur().vars.add(n.id.name); continue; }
    if (n.type === 'ClassDeclaration') { if (n.id) cur().vars.add(n.id.name); continue; }
    if (FN.has(n.type)) continue;                 // its own function scope
    if (n.type === 'VariableDeclaration') {
      const dscope = n.kind === 'var' ? findVarScope() : cur();
      for (const d of n.declarations) {
        patternNames(d.id).forEach((name) => {
          if (n.kind === 'var') { if (!dscope.vars.has(name)) dscope.vars.add(name); }
          else if (!dscope.lexical.has(name)) dscope.lexical.set(name, { node: d, kind: n.kind });
        });
      }
    }
    for (const c of children(n)) st.push(c);
  }
}
walk(ast, null, 'ast');
pop();

const seen = new Set();
const lines = src.split('\n');
const rows = [];
for (const f of issues) {
  const k = `${f.kind}|${f.name}|${f.line}`;
  if (seen.has(k)) continue;
  seen.add(k);
  rows.push(`${String(f.kind).padEnd(11)} ${f.name.padEnd(20)} line ${f.line}`
    + (f.decl ? ` (decl ${f.decl})` : '')
    + `   | ${(lines[f.line - 1] || '').trim().slice(0, 100)}`);
}
rows.sort((a, b) => (a.match(/line (\d+)/) || [0, 0])[1] - (b.match(/line (\d+)/) || [0, 0])[1]);
for (const r of rows) console.log(r);
console.log(`scan: ${rows.length} finding(s) in ${file}`);
