/* End-to-end proof for the reported bug, driven with REAL pointer input.

 * Reported symptom: opening Add food and tapping a Frequently-logged chip
 * closed the dialog and left the user on the day view — no food added.
 *
 * Why real input instead of el.click(): the chip's handler threw, so the click
 * bubbled on to the Add sheet's tap-outside handler, which then closed
 * everything. That requires a genuine dispatched click; el.click() reproduces
 * neither the exception's consequences nor the sheet handoff faithfully. Every
 * interaction here is a CDP mouse press/release at the element's real screen
 * coordinates, and the final assertions read the SERVER, not the DOM.
 *
 * Usage: node tests/verify_add_food_flow.mjs [baseURL]
 * Throwaway server:
 *   MACROLOG_DATA=$(mktemp -d) python3 server.py --port 8790 --no-browser
 *
 * SAFETY: this suite logs and deletes meals. It refuses to run against a
 * server that already holds data — same rule as tests/api_test.py and
 * tests/browser_check.mjs — because a passing "the meal was stored" check
 * against production would itself write to the live database. Set
 * ML_ALLOW_LIVE=1 to override deliberately.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.argv[2] || 'http://127.0.0.1:8790/';
const CHROME = process.env.CHROME
  || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const profile = mkdtempSync(join(tmpdir(), 'ml-verify-'));
const port = 9573;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Refuse anything but an empty local throwaway server. The checks below POST
// meals, so an accidental run against the deployment would write test food
// into someone's real log — and the cleanup only removes what it created.
if (process.env.ML_ALLOW_LIVE !== '1') {
  const host = (BASE.match(/^https?:\/\/([^/:]+)/) || [])[1] || '';
  const local = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(host);
  let empty = false;
  try {
    const h = await (await fetch(new URL('api/history?days=3660', BASE))).json();
    empty = !(h.weights || []).length && !(h.intake || []).some((d) => d.meals);
  } catch { empty = false; }
  if (!local || !empty) {
    console.error(`refusing to run: ${BASE} is not an empty local throwaway server. `
      + 'Start one with MACROLOG_DATA=$(mktemp -d), or set ML_ALLOW_LIVE=1.');
    process.exit(2);
  }
}

const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--no-sandbox',
  '--disable-crash-reporter', `--crash-pads-dir=${profile}/crashpad`,
  '--window-size=430,900', 'about:blank',
], { stdio: 'ignore' });

let ws, msgId = 0;
const pending = new Map();
const pageErrors = [];

const send = (method, params = {}) => {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
};

async function connect() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const t = list.find((x) => x.type === 'page');
      if (t) {
        ws = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
        ws.onmessage = (ev) => {
          const m = JSON.parse(ev.data);
          if (m.id && pending.has(m.id)) {
            const { resolve, reject } = pending.get(m.id);
            pending.delete(m.id);
            m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
          } else if (m.method === 'Runtime.exceptionThrown') {
            pageErrors.push(m.params.exceptionDetails.exception?.description
              || m.params.exceptionDetails.text);
          } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
            pageErrors.push('console.error '
              + m.params.args.map((a) => a.value ?? a.description).join(' '));
          }
        };
        return;
      }
    } catch {}
    await sleep(250);
  }
  throw new Error('chrome did not come up');
}

// Evaluate a script in the page. `script` may be an expression or a statement
// list; wrapping in an async IIFE with `return` would be a syntax error for the
// statement form and would silently return undefined if the sniffing got it
// wrong, so the caller says which one it is.
async function evl(script, { stmt = false } = {}) {
  const wrapped = stmt
    ? `(async () => {\n${script}\n})()`
    : `(async () => {\nreturn (${script});\n})()`;
  const r = await send('Runtime.evaluate', {
    expression: wrapped, awaitPromise: true, returnByValue: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    // A parse error means the string THIS file built is not valid JS, which is
    // a test bug, not an app bug. Show the rejected script: without it the only
    // clue is "SyntaxError: missing ) after argument list", which reads like a
    // broken app and sends you looking in static/app.js.
    throw new Error(`${d.exception?.description || d.text}\n--- script ---\n${wrapped.slice(0, 600)}`);
  }
  return r.result.value;
}

// Real click at the centre of a control.
async function click({ id, selector, text }) {
  const rx = text ? `new RegExp(${JSON.stringify(text.source)}, ${JSON.stringify(text.flags)})` : 'null';
  const box = await evl(`(() => {
    const rx = ${rx};
    const sel = ${JSON.stringify(selector || null)};
    let el = ${JSON.stringify(id || null)}
      ? document.getElementById(${JSON.stringify(id)})
      : null;
    if (!el) {
      const all = [...document.querySelectorAll(sel || 'button')];
      el = rx ? all.find((n) => rx.test(n.textContent)) : all[0];
    }
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
             text: el.textContent.trim().replace(/\\s+/g, ' ').slice(0, 44),
             w: Math.round(r.width), h: Math.round(r.height) };
  })()`);
  if (!box) {
    const ids = await evl(`JSON.stringify([...document.querySelectorAll('button')]
      .map((b) => b.id || b.className).filter(Boolean).slice(0, 30))`);
    throw new Error(`no control matched ${JSON.stringify({ id, selector, text })}; buttons: ${ids}`);
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y,
    button: 'left', clickCount: 1, buttons: 1 });
  await sleep(60);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y,
    button: 'left', clickCount: 1, buttons: 0 });
  return box;
}

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail && !ok ? ' — ' + detail : ''}`);
  if (!ok) failures++;
};

try {
  await connect();
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: BASE });
  await sleep(2500);

  const seeded = await evl(`(async () => {
    for (let i = 0; i < 3; i++) {
      await fetch('/api/meals', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'Banana', calories: 82, protein: 1,
          carbs: 21, fat: 0, source: 'manual',
          items: [{ name: 'Banana', grams: 118, calories: 82, protein: 1,
            carbs: 21, fat: 0, fiber: 3 }] }) });
    }
    const st = await (await fetch('/api/state')).json();
    return st.meals.length;
  })()`, { stmt: false });
  // `evl` above wraps as `return (<script>)`, and the script is itself an async
  // IIFE, so it resolves to the meal count.
  const before = Number(seeded);
  check('seeded history so a chip exists', before >= 3, `meals: ${before}`);

  // 1. Open the Add sheet with a real click. Which Add control is on screen
  // depends on whether the day already has meals, so try the floating + and
  // fall back to the header button; both call openAddSheet().
  const fabVisible = await evl(`(() => {
    const f = document.getElementById('btn-add-meal-fab');
    if (!f) return false;
    const r = f.getBoundingClientRect();
    const cs = getComputedStyle(f);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  })()`);
  await click(fabVisible ? { id: 'btn-add-meal-fab' } : { id: 'btn-add-meal' });
  await sleep(900);
  const addOpen = await evl(`!document.getElementById('add-sheet').hidden`);
  check('the Add control opens the Add food sheet', addOpen === true, `fab visible: ${fabVisible}`);

  const chipCount = await evl(`document.querySelectorAll('#quick-chips .chip').length`);
  check('Frequently logged shows chips', chipCount >= 1, `chips: ${chipCount}`);

  // 2. The reported failing gesture: a real tap on a Frequently-logged chip.
  const chip = await click({ selector: '#quick-chips .chip', text: /Banana/ });
  await sleep(700);
  const after = JSON.parse(await evl(`JSON.stringify({
    addOpen: !document.getElementById('add-sheet').hidden,
    reviewOpen: !document.getElementById('review-sheet').hidden,
    onDayView: document.getElementById('view-today').classList.contains('active')
      && document.getElementById('add-sheet').hidden
      && document.getElementById('review-sheet').hidden,
    name: (typeof compItems === 'undefined' ? {} : (compItems[0] || {})).name || null,
    kcal: document.getElementById('r-cal').value,
    prov: document.getElementById('r-prov').textContent
  })`));

  check('tapping a Frequently-logged chip opens the review sheet',
    after.reviewOpen === true, JSON.stringify(after));
  check('it does NOT just vanish back to the day view',
    after.onDayView === false, JSON.stringify(after));
  check('the Add sheet hands off cleanly (not left open underneath)',
    after.addOpen === false, JSON.stringify(after));
  check('the review is prefilled with the tapped food and its calories',
    after.name === 'Banana' && Number(after.kcal) === 82, JSON.stringify(after));
  check('it is labelled a re-log, not an AI estimate',
    /Re-logged from your history/.test(after.prov), after.prov);

  // 3. Save — the second shipped bug lived here (every Save threw).
  await click({ id: 'btn-save-review' });
  await sleep(2000);
  const res = JSON.parse(await evl(`JSON.stringify({
    reviewOpen: !document.getElementById('review-sheet').hidden,
    toast: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent
  })`));
  const afterCount = await evl(`(await (await fetch('/api/state')).json()).meals.length`);

  check('Save closes the review sheet', res.reviewOpen === false, JSON.stringify(res));
  check('Save stores the food on the server', Number(afterCount) === before + 1,
    `meals ${before} -> ${afterCount}`);
  check('no error toast on save', !/error|cannot|failed|initialization/i.test(res.toast),
    res.toast);
  check('the whole flow raised no page errors', pageErrors.length === 0,
    pageErrors.join(' | ').slice(0, 400));

  try {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot?.data) {
      writeFileSync(join(process.cwd(), 'add-food-fixed.png'), Buffer.from(shot.data, 'base64'));
      console.log('  screenshot -> add-food-fixed.png');
    }
  } catch {}
} catch (e) {
  console.error('ERR', e.message);
  failures++;
}

ws?.close();
chrome.kill();
await sleep(500);
rmSync(profile, { recursive: true, force: true });
console.log(failures === 0
  ? '\nAdd-food flow verified end to end with real taps.'
  : `\n${failures} check(s) failed.`);
process.exit(failures ? 1 : 0);
