/* Headless-Chrome smoke test for the settings "auto"/"locked" toggle.
 * Uses only Chrome's DevTools Protocol over plain WebSocket (no npm deps).
 * Usage: node tests/browser_check.mjs <baseURL> [sessionCookie]
 * Exits non-zero if any uncaught JS error / console.error appears, or if the
 * toggle does not flip state as expected.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.argv[2] || 'http://127.0.0.1:8790/';
const COOKIE = process.argv[3] || '';
// IMPORTANT: give this suite its OWN server + MACROLOG_DATA directory. It
// writes meals and weights, which perturb api_test's consumed/trend assertions
// when both share one database (api_test then fails for reasons unrelated to
// the code under test). Suggested invocation:
//   MACROLOG_DATA=$(mktemp -d) python3 server.py --port 8790 --no-browser &
//   node tests/browser_check.mjs http://127.0.0.1:8790/
// Optional: route the real hostname to a local port-forward (e.g. an SSH
// tunnel) so headless Chrome can reach deployments that its network stack
// cannot touch directly. TLS is still validated against the REAL hostname.
const TUNNEL = process.env.ML_TUNNEL_MAP || '';   // e.g. "host:443=127.0.0.1:1443"
const HOST = (BASE.match(/^https?:\/\/([^/:]+)/) || [])[1];
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// Safety: this suite overwrites 21 days of weights, resets the calorie target,
// and leaves test meals behind. Never point it at real data by accident.
if (process.env.ML_ALLOW_LIVE !== '1') {
  const local = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(HOST || '');
  let empty = false;
  try {
    const h = await (await fetch(new URL('api/history?days=3660', BASE))).json();
    empty = !(h.weights || []).length && !(h.intake || []).some(d => d.meals);
  } catch { empty = false; }
  if (!local || COOKIE || TUNNEL || !empty) {
    console.error(`refusing to run: ${BASE} is not an empty local throwaway server. ` +
      'Start one with MACROLOG_DATA=$(mktemp -d), or set ML_ALLOW_LIVE=1 if you really mean it.');
    process.exit(2);
  }
}

const profile = mkdtempSync(join(tmpdir(), 'ml-chrome-'));
const port = 9557;
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--no-sandbox',
  '--disable-crash-reporter', `--crash-pads-dir=${profile}/crashpad`,
  '--window-size=430,900',
  ...(TUNNEL ? [`--host-resolver-rules=MAP ${HOST} ${TUNNEL.split('=')[1]}`] : []),
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitForJson(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await sleep(250);
  }
  throw new Error(`CDP endpoint not ready: ${url}`);
}

function cdp(wsUrl) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const pending = new Map(); const events = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      else events.push(m);
    };
    ws.onopen = () => resolve({
      send(method, params = {}) {
        return new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
      },
      events, ws,
    });
  });
}

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
};

try {
  const list = await waitForJson(`http://127.0.0.1:${port}/json/list`);
  const target = list.find(t => t.type === 'page');
  if (!target?.webSocketDebuggerUrl) throw new Error('no CDP page target: ' + JSON.stringify(target));
  const client = await cdp(target.webSocketDebuggerUrl);
  const { send } = client;

  // Helper: evaluate JS in the page and return the JSON value (throws on error).
  // send() resolves the raw CDP envelope: { id, result: { result: RemoteObject }, exceptionDetails? }.
  const evalJson = async (expr, tries = 3) => {
    for (let i = 0; i < tries; i++) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('page threw: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
      const res = r.result?.result || {};
      if (res.type === 'null') return null;
      if (res.type === 'undefined') return undefined;   // fire-and-forget expressions
      if ('value' in res && res.value !== undefined) return res.value;
      await sleep(500);
    }
    throw new Error('evaluate returned no value: ' + expr.slice(0, 80));
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');
  // Fresh browser context: start from a clean SW slate so the app registers
  // exactly once (see app.js note about Chrome's wedged-SW failure mode).
  await evalJson(`navigator.serviceWorker.getRegistrations ? navigator.serviceWorker.getRegistrations().then(rs => Promise.all(rs.map(r => r.unregister())).then(() => 'sw cleared')) : 'n/a')`).catch(() => {});

  // Disable service-worker registration for this run. Root cause of the
  // endless hangs we chased: headless Chrome ends up with an ACTIVE but
  // non-responsive SW for this origin (proven — postMessage gets no reply and
  // handler-triggered POSTs never reach the server, while identical fetches
  // from the console succeed). The SW only provides offline caching; it is not
  // what these checks exercise, and a wedged worker makes every POST hang.
  // Stubbing registration before any document script runs removes the whole
  // failure class and makes runs deterministic.
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try {
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: { register: () => Promise.reject(new Error('sw disabled for test')),
                 getRegistration: () => Promise.resolve(undefined),
                 getRegistrations: () => Promise.resolve([]),
                 addEventListener: () => {}, removeEventListener: () => {},
                 controller: null, ready: new Promise(() => {}) },
      });
    } catch (_) {}`,
  });

  // Stall detector: wrap window.fetch to track in-flight requests. If one has
  // been outstanding >5s, the watchdog recovers the page (belt and braces —
  // with the SW stubbed out this should never trigger).
  const installWatchdog = () => evalJson(`(() => {
    if (window.__wd) return 'already';
    window.__wd = { inflight: new Map(), released: 0 };
    const of = window.fetch.bind(window);
    window.fetch = function(u, o) {
      const key = String(u) + '#x';
      window.__wd.inflight.set(key, Date.now());
      return of(u, o).finally(() => window.__wd.inflight.delete(key));
    };
    return 'installed';
  })()`);
  const waitForBoot = async (ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      await sleep(400);
      const ok = await evalJson(`typeof state !== 'undefined' && !!state`).catch(() => false);
      if (ok) return true;
    }
    return false;
  };
  const watchdog = async () => {
    let stuckUrls = [];
    try {
      stuckUrls = await evalJson(`[...window.__wd.inflight.entries()].filter(([,t])=>Date.now()-t>5000).map(([k])=>k.split('#')[0])`);
    } catch { return; }
    if (!stuckUrls.length) return;
    console.log('[harness] watchdog: stalled ' + stuckUrls.join(',') + ' — aborting & reloading');
    // Headless-Chrome wedge: an aborted-then-retried POST to the same URL can
    // hang forever in the renderer. Unregistering the SW releases (aborts) the
    // in-flight fetches so handlers unwind; a reload resets per-page UI state.
    await evalJson(`(async()=>{const rs=await navigator.serviceWorker.getRegistrations();await Promise.all(rs.map(r=>r.unregister()))})()`).catch(() => {});
    await sleep(800);
    await send('Page.navigate', { url: BASE });
    if (!await waitForBoot()) throw new Error('page failed to re-boot after watchdog reload');
    await installWatchdog();
    await sleep(300); drain();
  };
  if (COOKIE) {
    await send('Network.setCookie', { name: 'macrolog_session', value: COOKIE, url: BASE, path: '/' });
  }

  const jsErrors = [];
  client.events; // collected below via polling helper
  const drain = () => {
    for (const e of client.events.splice(0)) {
      if (e.method === 'Runtime.exceptionThrown')
        jsErrors.push(e.params.exceptionDetails?.exception?.description || JSON.stringify(e.params.exceptionDetails));
      if (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error')
        jsErrors.push('console.error: ' + (e.params.args || []).map(a => a.value ?? a.description).join(' '));
      if (e.method === 'Log.entryAdded' && e.params.entry.level === 'error' && e.params.entry.source !== 'network')
        jsErrors.push('log: ' + e.params.entry.text);
    }
  };

  // Count errors raised between two calls: drain() is batched elsewhere, so a
  // test that wants "did THIS interaction throw?" must drain first, act, then
  // drain again. Without the pre-drain, an earlier section's error is charged
  // to whichever check happens to run next.
  const jsErrorCount = () => { drain(); return jsErrors.length; };

  await send('Page.navigate', { url: BASE });
  // Wait for the app to boot (window state populated by first refresh()).
  let booted = false;
  for (let i = 0; i < 40 && !booted; i++) {
    await sleep(500);
    // typeof-guard: evaluating a bare `state` throws ReferenceError if app.js
    // never ran, which would mask the real diagnosis.
    booted = await evalJson(`typeof state !== 'undefined' && !!state`).catch((e) => { console.log('probe err:', String(e.message).slice(0,140)); return false; });
    if (i === 5) console.log('mid-boot location:', await evalJson(`location.href`).catch(() => '?'));
  }
  if (!booted) throw new Error('app never booted (state stayed null) — check auth/redirect');
  await sleep(1000);
  await installWatchdog();
  await sleep(200); drain();   // drop any events from setup before baseline
  check('initial load has no JS errors', jsErrors.length === 0, jsErrors.join(' | ').slice(0, 300));



  // Switch to Settings view.
  await evalJson(`document.querySelector('button[data-view="settings"]').click()`);
  await sleep(1200); drain();

  const btnState = () => evalJson(`(({
      label: document.getElementById('btn-unlock').textContent.trim(),
      targetVal: document.getElementById('s-target').value,
      placeholder: document.getElementById('s-target').placeholder,
      targetHint: document.getElementById('s-target-hint').textContent,
      hintHidden: document.getElementById('s-target-hint').hidden,
      title: document.getElementById('s-target').title,
      autoDisabled: document.getElementById('s-autoadapt').disabled,
      autoChecked: document.getElementById('s-autoadapt').checked,
      calcHidden: document.getElementById('s-target-calc').hidden,
      calcLines: [...document.querySelectorAll('#s-target-calc-list li')]
        .map(li => li.textContent).join(' | '),
      viewActive: document.getElementById('view-settings').classList.contains('active')}))`);
  const serverTarget = () => evalJson(`fetch('/api/state').then(r=>r.json()).then(d=>({
      v: d.settings.calorie_target ?? null,
      locked: !!d.settings.calorie_target_locked,
      auto: d.settings.auto_adapt !== false,
      mode: (d.target_detail || {}).mode}))`);

  let s0 = await btnState();
  // Reset the pinned target first: the assertions below need the "auto"
  // starting state, and an earlier run may have left a manual value.
  await evalJson(`fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ calorie_target: null, calorie_target_locked: false, auto_adapt: true })
  }).then(r => r.json())`);
  await evalJson(`refresh()`); await sleep(900);
  s0 = await btnState();
  check('settings view active', s0.viewActive);
  check('auto target shows as a ghost placeholder',
        s0.label === 'auto' && s0.targetVal === '' && /^\d[\d,]*$/.test(s0.placeholder || ''),
        JSON.stringify(s0));
  check('auto target hint and tooltip explain the calculation',
        s0.hintHidden === false && /Auto target/.test(s0.targetHint || '')
        && /BMR/.test(s0.title || '') && /Goal/.test(s0.title || ''),
        JSON.stringify({ hint: s0.targetHint, title: s0.title }));
  check('calculation detail is available on tap (mobile-friendly)',
        s0.calcHidden === false && /BMR/.test(s0.calcLines || '')
        && /Goal/.test(s0.calcLines || ''), JSON.stringify({ hidden: s0.calcHidden, lines: s0.calcLines }));

  // ---- AI provider card: empty state + add/edit sheet wiring --------------
  const provUi = await evalJson(`(() => {
    const list = state.settings.providers || [];
    return {count: list.length, emptyHidden: document.getElementById('provider-empty').hidden,
            add: !!document.getElementById('btn-add-provider'),
            oldEdit: !!document.getElementById('btn-edit-providers')};
  })()`);
  check('provider empty state matches the saved list',
        provUi.emptyHidden === (provUi.count > 0), JSON.stringify(provUi));
  check('provider add control exists and old shared editor is gone',
        provUi.add && !provUi.oldEdit, JSON.stringify(provUi));

  const provErrs = jsErrors.length;
  await evalJson(`document.getElementById('btn-add-provider').click()`);
  await sleep(300);
  const provSheet = await evalJson(`({
    hidden: document.getElementById('provider-sheet').hidden,
    kind: document.getElementById('prov-kind').value,
    base: document.getElementById('prov-base').value,
    keyType: document.getElementById('prov-key').type,
    share: !!document.getElementById('prov-share'),
    shareChecked: document.getElementById('prov-share').checked,
    sharedSection: !!document.getElementById('shared-provider-wrap')})`);
  check('Add provider opens the OpenRouter preset',
        !provSheet.hidden && provSheet.kind === 'openrouter' &&
        provSheet.base.includes('openrouter.ai') && provSheet.keyType === 'password',
        JSON.stringify(provSheet));
  check('Provider sheet exposes an off-by-default share toggle',
        provSheet.share && provSheet.shareChecked === false && provSheet.sharedSection,
        JSON.stringify(provSheet));
  await evalJson(`document.getElementById('btn-prov-cancel').click()`);
  await sleep(200); watchdog(); drain();
  check('opening/closing the provider sheet has no JS error',
        jsErrors.length === provErrs, jsErrors.slice(provErrs).join(' | ').slice(0, 300));

  // ---- Apple Health token: generate, reveal, revoke ---------------------
  const healthErrs = jsErrors.length;
  const health = await evalJson(`(async () => {
   try {
    window.confirm = () => true;
    document.getElementById('btn-health-token').click();
    await new Promise(r => setTimeout(r, 900));
    const token = document.getElementById('health-token').value;
    const revealed = !document.getElementById('health-token-reveal').hidden;
    const configured = !!state.settings.health_token_set;
    const status = document.getElementById('health-export-status').textContent;
    const statusHidden = document.getElementById('health-export-status').hidden;
    const pendingUrl = document.getElementById('health-pending-url').textContent;
    const auth = { 'Authorization': 'Bearer ' + token };
    const day = await fetch('/health/day', { headers: auth }).then(r => r.json());
    await fetch('/health/ack', {
      method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dates: [day.date] }),
    });
    await refresh();
    renderSettings();
    const confirmedStatus = document.getElementById('health-export-status').textContent;
    const confirmedWarn = document.getElementById('health-export-status').classList.contains('warn');
    document.getElementById('btn-health-guide').click();
    const guideOpen = !document.getElementById('health-guide-sheet').hidden;
    const guideText = document.getElementById('health-guide-sheet').textContent;
    document.getElementById('btn-health-guide-close').click();
    const guideClosed = document.getElementById('health-guide-sheet').hidden;
    document.getElementById('btn-health-revoke').click();
    await new Promise(r => setTimeout(r, 900));
    return { tokenLen: token.length, revealed, configured, status, statusHidden, pendingUrl,
             confirmedStatus, confirmedWarn, guideOpen, guideClosed,
             guideHasBackfill: guideText.includes('Repeat with Each') && guideText.includes('health/ack'),
             revoked: !state.settings.health_token_set,
             revealAfter: document.getElementById('health-token-reveal').hidden };
   } catch (e) { return { error: String(e), stack: e && e.stack }; }
  })()`);
  check('Apple Health token can be generated and shown once',
        health.tokenLen >= 32 && health.revealed === true && health.configured === true,
        JSON.stringify(health));
  check('Apple Health status shows confirmed/pending state',
        health.statusHidden === false && /confirmed|pending/i.test(health.status || ''),
        JSON.stringify(health));
  check('confirmed export warns against duplicate logging',
        /already confirmed/i.test(health.confirmedStatus || '') && health.confirmedWarn === true,
        JSON.stringify(health));
  check('Apple Health guide opens with backfill instructions',
        health.guideOpen === true && health.guideClosed === true
        && health.guideHasBackfill === true, JSON.stringify(health));
  check('Apple Health backfill endpoint points at /health/pending',
        /\/health\/pending$/.test(health.pendingUrl || ''), health.pendingUrl);
  check('Apple Health token can be revoked',
        health.revoked === true && health.revealAfter === true, JSON.stringify(health));
  check('Apple Health token controls produced no JS error',
        jsErrors.length === healthErrs, jsErrors.slice(healthErrs).join(' | ').slice(0, 300));

  // Typing a target pins it as manual; clearing the box returns to auto.
  const typeManual = await evalJson(`(() => {
    const i = document.getElementById('s-target');
    i.value = '2000';
    i.dispatchEvent(new Event('input', { bubbles: true }));
    return { label: document.getElementById('btn-unlock').textContent.trim(),
             hint: document.getElementById('s-target-hint').textContent,
             autoDisabled: document.getElementById('s-autoadapt').disabled,
             placeholder: i.placeholder };
  })()`);
  check('typing a target switches the field to manual',
        typeManual.label === 'manual' && /Manual target/.test(typeManual.hint)
        && typeManual.autoDisabled === true && typeManual.placeholder === '',
        JSON.stringify(typeManual));
  const errsBefore = jsErrors.length;
  await evalJson(`document.getElementById('btn-save').click()`);
  await sleep(2600); await watchdog(); drain();
  check('manual target save produced no JS error',
        jsErrors.length === errsBefore, jsErrors.slice(errsBefore).join(' | ').slice(0, 300));
  let s1 = await btnState();
  check('saved target shows as manual',
        s1.label === 'manual' && s1.targetVal === '2000'
        && s1.autoDisabled === true && /Manual target/.test(s1.targetHint || ''),
        JSON.stringify(s1));
  const st1 = await serverTarget().catch(() => null);
  check('server stores a manual target',
        !!st1 && st1.v === 2000 && st1.locked === true && st1.auto === false,
        JSON.stringify(st1));

  const errsBefore2 = jsErrors.length;
  await evalJson(`(() => {
    const i = document.getElementById('s-target');
    i.value = '';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const cleared = await btnState();
  check('clearing the target returns the field to auto',
        cleared.label === 'auto' && cleared.targetVal === ''
        && cleared.autoDisabled === false && /Auto target/.test(cleared.targetHint || ''),
        JSON.stringify(cleared));
  await evalJson(`document.getElementById('btn-save').click()`);
  await sleep(2600); await watchdog(); drain();
  check('clearing the target produced no JS error',
        jsErrors.length === errsBefore2, jsErrors.slice(errsBefore2).join(' | ').slice(0, 300));
  let s2 = await btnState();
  check('auto target is shown as a ghost again',
        s2.label === 'auto' && s2.targetVal === '' && /^\d[\d,]*$/.test(s2.placeholder || '')
        && s2.autoDisabled === false, JSON.stringify(s2));
  const st2 = await serverTarget().catch(() => null);
  check('server has no manual pin after clearing',
        !!st2 && st2.locked === false && st2.auto === true,
        JSON.stringify(st2));

  // The auto/manual button is a shortcut for the same two transitions.
  const errsBefore3 = jsErrors.length;
  await evalJson(`document.getElementById('btn-unlock').click()`);
  await sleep(2600); await watchdog(); drain();
  let s3 = await btnState();
  check('auto/manual button pins the current auto target',
        s3.label === 'manual' && Number(s3.targetVal) > 0, JSON.stringify(s3));
  await evalJson(`document.getElementById('btn-unlock').click()`);
  await sleep(2600); await watchdog(); drain();
  let s4 = await btnState();
  check('auto/manual button returns to auto',
        s4.label === 'auto' && s4.targetVal === '', JSON.stringify(s4));
  check('target mode toggling produced no JS error',
        jsErrors.length === errsBefore3, jsErrors.slice(errsBefore3).join(' | ').slice(0, 300));

  // ---- Day browsing: prev-day navigation + past-day meal editor ----------
  // Seed a meal on yesterday via the API (in-page fetch carries the cookie).
  const ySeed = await evalJson(`(async () => {
    const d = new Date(); d.setDate(d.getDate() - 1);
    const iso = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
    const r = await fetch('/api/meals', { method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ description: 'browser-check yesterday', calories: 123, protein: 9, carbs: 12, fat: 4, date: iso }) });
    return { status: r.status, iso };
  })()`);
  check('seeded meal on yesterday', ySeed.status >= 200 && ySeed.status < 300, JSON.stringify(ySeed));

  await evalJson(`document.querySelector('button[data-view="today"]').click()`);
  await sleep(800);
  const titleToday = await evalJson(`document.getElementById('day-title').textContent`);
  check('today header says "Today"', titleToday === 'Today', `title=${titleToday}`);

  const errsB = jsErrors.length;
  await evalJson(`document.getElementById('btn-day-prev').click()`);
  await sleep(2500); await watchdog(); drain();
  check('prev-day click produced no JS error', jsErrors.length === errsB, jsErrors.slice(errsB).join(' | ').slice(0, 300));
  const yView = await evalJson(`({date: state.date, hasMeal: state.meals.some(m => m.description === 'browser-check yesterday'),
    nextDisabled: document.getElementById('btn-day-next').disabled})`);
  check('viewing yesterday shows seeded meal', yView.hasMeal, JSON.stringify(yView));
  check('next-arrow enabled on yesterday', yView.nextDisabled === false);

  // Tap the meal row -> should open the review sheet in edit mode.
  const errsC = jsErrors.length;
  await evalJson(`(() => { const row = [...document.querySelectorAll('.meal-row')].find(r => r.textContent.includes('browser-check yesterday')); row.click(); })()`);
  await sleep(1500); await watchdog(); drain();
  check('past-day tap produced no JS error', jsErrors.length === errsC, jsErrors.slice(errsC).join(' | ').slice(0, 300));
  const sheet = await evalJson(`({open: !document.getElementById('review-sheet').hidden,
    desc: document.getElementById('r-desc').value, kcal: document.getElementById('r-cal').value})`);
  check('review sheet opened with the meal', sheet.open && sheet.desc === 'browser-check yesterday' && sheet.kcal === '123', JSON.stringify(sheet));
  await evalJson(`document.getElementById('btn-cancel-review').click()`);

  // Back to today via next arrow.
  await evalJson(`document.getElementById('btn-day-next').click()`);
  await sleep(2500); await watchdog();
  const backToday = await evalJson(`({title: document.getElementById('day-title').textContent, gone: !state.meals.some(m => m.description === 'browser-check yesterday')})`);
  check('next-arrow returns to Today without the old meal', backToday.title === 'Today' && backToday.gone, JSON.stringify(backToday));

  // Cleanup: delete the seeded meal so repeated runs stay idempotent.
  await evalJson(`(async () => {
    const h = await fetch('/api/history?days=7').then(r=>r.json());
    const y = h.intake.find(d => d.meals > 0 && d.date !== new Date().toISOString().slice(0,10));
    if (!y) return null;
    const st = await fetch('/api/state?date=' + y.date).then(r=>r.json());
    const m = st.meals.find(mm => mm.description === 'browser-check yesterday');
    if (m) await fetch('/api/meals/' + m.id, { method: 'DELETE' });
    return m ? m.id : null;
  })()`);

  // Pin the offline stub provider so estimate calls don't hit the live model
  // (60-200s when healthy, flaky otherwise). LOCAL TARGETS ONLY: `providers`
  // lives in the SHARED settings blob, so pinning against production silently
  // replaced the household's real vision chain with the stub -- twice. On a
  // remote target we accept slow estimates rather than corrupting config.
  const isLocalTarget = /^https?:\/\/(127\.|localhost|\[::1\])/.test(BASE);
  if (isLocalTarget) {
    const pinned = await evalJson(`fetch('/api/settings', { method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providers: [{ kind: 'stub' }] }) }).then(r => r.status)`);
    if (pinned !== 200) console.log('[harness] warning: could not pin stub provider (' + pinned + ')');
  } else {
    console.log('[harness] remote target: not touching shared provider config');
  }

  // ---- Unified Add-meal sheet: photos + text composed into one estimate ----
  await evalJson(`(() => { document.querySelector('button[data-view="today"]').click();
    if (typeof closeSheets === 'function') closeSheets(); })()`);
  await sleep(800); drain();

  check('single + Add button replaces the old three', await evalJson(
    `!!document.getElementById('btn-add-meal') && !document.getElementById('btn-describe')
      && !document.getElementById('btn-manual') && !!document.getElementById('btn-add-meal-fab')`));

  const errsD = jsErrors.length;
  await evalJson(`document.getElementById('btn-add-meal').click()`);
  await sleep(400); drain();
  check('add sheet opens from + button', await evalJson(`!document.getElementById('add-sheet').hidden`));

  // Stage two images client-side (plate + label) without any file dialog:
  // synthesize File objects and drive the same staging path the UI uses.
  await evalJson(`(() => {
    const mk = (name) => new File([new Uint8Array([255,216,255,224].concat(Array(600).fill(7)))], name, {type:'image/jpeg'});
    stagedPhotos.length = 0;
    stageFile(mk('plate.jpg')); stageFile(mk('label.jpg'));
  })()`);
  await sleep(900);
  check('two photos staged in tray', await evalJson(`stagedPhotos.length === 2
    && document.querySelectorAll('#photo-tray .thumb-wrap').length === 2`));

  await evalJson(`document.getElementById('a-text').value = 'about half the box of pasta'`);
  await evalJson(`document.getElementById('btn-estimate-meal').click()`);
  // Remote targets hit the real model (can take minutes); poll for the spinner
  // to clear rather than sleeping a fixed amount that races later sections.
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    if (await evalJson(`document.getElementById('loading').hidden`)) break;
  }
  await watchdog(); drain();
  check('multi-input estimate produced no JS error', jsErrors.length === errsD,
        jsErrors.slice(errsD).join(' | ').slice(0, 300));

  const rev = await evalJson(`({open: !document.getElementById('review-sheet').hidden,
    desc: document.getElementById('r-desc').value,
    nItems: typeof compItems !== 'undefined' ? compItems.length : -1,
    staged: typeof stagedForSave !== 'undefined' ? stagedForSave.length : -1})`);
  check('review sheet opened with estimate', rev.open && rev.nItems >= 1, JSON.stringify(rev));
  check('both temp photos carried forward for save', rev.staged === 2, `staged=${rev.staged}`);

  // Save and confirm BOTH photos attach to the meal.
  const errsE = jsErrors.length;
  await evalJson(`document.getElementById('btn-save-review').click()`);
  await sleep(2800); await watchdog(); drain();
  check('saving multi-photo meal produced no JS error', jsErrors.length === errsE,
        jsErrors.slice(errsE).join(' | ').slice(0, 300));
  const twoShot = await evalJson(`(async () => {
    const r = await fetch('/api/state').then(x=>x.json());
    const m = r.meals.find(x => (x.photos||[]).length >= 2);
    return m ? {id:m.id, n:m.photos.length} : null })()`);
  check('meal stored with both photos', !!twoShot && twoShot.n === 2, JSON.stringify(twoShot));

  // ---- Long review keeps Cancel/Save pinned at the bottom ----------------
  // The reported annoyance: a long component list buried the save button at the
  // end of the scroll. The action row must be visible on open and stay put.
  const pinned = await evalJson(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const items = Array.from({ length: 12 }, (_, i) => ({
      name: 'pin item ' + i, detail: '', grams: 50, calories: 100,
      protein: 5, carbs: 10, fat: 4, fiber: 1 }));
    openReview({ estimate: { description: 'pin test', calories: 1200, protein: 60,
      carbs: 120, fat: 48, items, date: todayISO(),
      ts: Math.floor(Date.now() / 1000) }, provider: 'stub' });
    // Wait out the 260ms rise animation; measuring mid-transform reads the
    // sheet one full height lower than where it settles.
    await wait(400);
    const body = document.getElementById('review-scroll');
    const bar = document.querySelector('#review-sheet .review-actions');
    const r0 = bar.getBoundingClientRect();
    const out = {
      scrollable: body.scrollHeight > body.clientHeight + 2,
      startsAtTop: body.scrollTop === 0,
      inViewport: r0.top >= 0 && r0.bottom <= window.innerHeight + 1,
      barTop: Math.round(r0.top),
      vh: window.innerHeight,
      saveInBody: body.contains(document.getElementById('btn-save-review')),
      saveIsPinned: getComputedStyle(document.querySelector('#review-sheet .sheet')).overflow === 'hidden',
    };
    // "Save & add another food" lives INSIDE the scroll area, so the pinned
    // footer above does not help it. It is position:sticky to the bottom of the
    // scroller: reachable without scrolling, and it settles into its natural
    // slot at the end of the list once you scroll there. Measured before the
    // fix: with a single-item meal the button sat at y=736 in a 496px window.
    const another = document.getElementById('btn-save-another');
    const a0 = another.getBoundingClientRect();
    out.anotherSticky = getComputedStyle(another).position === 'sticky';
    out.anotherVisibleOnOpen = a0.top >= 0 && a0.bottom <= window.innerHeight + 1;
    out.anotherClearsBar = a0.bottom <= r0.top + 1;
    body.scrollTop = body.scrollHeight;
    await wait(80);
    const r1 = bar.getBoundingClientRect();
    out.barHeldWhileScrolling = Math.abs(r1.top - r0.top) <= 1;
    out.scrolledToEnd = body.scrollTop > 0;
    const a1 = another.getBoundingClientRect();
    out.anotherVisibleAtEnd = a1.top >= 0 && a1.bottom <= window.innerHeight + 1;
    out.anotherSettledAboveBar = a1.bottom <= r1.top + 2;
    // Does the button still float over the list, or has it settled into its own
    // slot? Screen position cannot say: while stuck it sits at a fixed y, and
    // once settled at the bottom of the list it lands at nearly the same y, so
    // "is it visible / above the footer" passes in both states. Nor can offset
    // inside the scrolled content: while sticky, offsetTop - scrollTop holds a
    // constant (measured 601 at 0%, 25%, 50%, 90% and 100% scroll), so it does
    // not change as the button settles. What does change is the gap to the last
    // card: while floating the button overlaps the content by roughly a whole
    // viewport (measured -3234px at scroll 0), and once settled it rests below
    // the final card with a small gap (measured -85px, the negative being the
    // scroller's own bottom padding). So: overlapping = floating, not =
    // settled. Both directions are asserted, so a plain non-sticky button and
    // a stuck-forever one each fail exactly one of them.
    const lastCardBottom = () => {
      let bottom = -Infinity;
      for (const el of body.querySelectorAll('.item-row')) {
        const r = el.getBoundingClientRect();
        if (r.bottom > bottom) bottom = r.bottom;
      }
      return bottom;
    };
    const floatsOverList = () =>
      another.getBoundingClientRect().top < lastCardBottom() - 4;
    body.scrollTop = Math.round(body.scrollHeight / 2);
    await wait(120);
    out.anotherFloatsMidList = floatsOverList();
    body.scrollTop = body.scrollHeight;
    await wait(120);
    out.anotherSettledAtEnd = !floatsOverList();
    document.getElementById('btn-cancel-review').click();
    out.closed = document.getElementById('review-sheet').hidden;
    return out;
  })()`);
  check('long review is scrollable but save bar is visible without scrolling',
        pinned.scrollable && pinned.startsAtTop && pinned.inViewport, JSON.stringify(pinned));
  check('save button lives outside the scrolling body',
        pinned.saveInBody === false && pinned.saveIsPinned === true, JSON.stringify(pinned));
  check('save bar stays put while the review body scrolls',
        pinned.barHeldWhileScrolling === true && pinned.scrolledToEnd === true, JSON.stringify(pinned));
  check('cancelling the long review closes it', pinned.closed === true, JSON.stringify(pinned));
  // "Save & add another food" is the one action the pinned footer does NOT
  // cover, because it is inside the scrolling body.
  check('Save & add another is sticky within the review body',
        pinned.anotherSticky === true, JSON.stringify(pinned));
  check('Save & add another is reachable without scrolling',
        pinned.anotherVisibleOnOpen === true && pinned.anotherClearsBar === true,
        JSON.stringify(pinned));
  check('Save & add another floats over the list mid-scroll',
        pinned.anotherFloatsMidList === true, JSON.stringify(pinned));
  check('Save & add another settles into its own slot at the end of the list',
        pinned.anotherVisibleAtEnd === true && pinned.anotherSettledAboveBar === true
        && pinned.anotherSettledAtEnd === true, JSON.stringify(pinned));

  // ---- Date/Time fields are styled like the rest of the form --------------
  // They were omitted from the shared input rule, so the review sheet showed
  // bare native controls (measured 114x23 at 12px font) beside a 44px/15px
  // description field, inside a 279px grid cell with 165px of empty space.
  // The suite runs at one viewport (430x900); these assertions are all
  // relative -- height vs the description field, width vs its own grid cell --
  // so they hold at any width and specifically fail the fixed native width.
  const dtStyled = await evalJson(`(async () => {
    closeSheets();
    openReview({ estimate: { description: 'Styled date check', calories: 620,
      protein: 45, carbs: 70, fat: 18, fiber: 9,
      items: [{ name: 'Chicken', grams: 200, calories: 330, protein: 40,
                carbs: 0, fat: 15, fiber: 0 }] }, source: 'photo' });
    await new Promise((r) => setTimeout(r, 400));
    const g = (id) => {
      const el = document.getElementById(id);
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height),
               fs: parseFloat(getComputedStyle(el).fontSize) };
    };
    const cell = document.getElementById('r-date').closest('.fld')
                   .getBoundingClientRect();
    return { desc: g('r-desc'), date: g('r-date'), time: g('r-time'),
             cellW: Math.round(cell.width) };
  })()`);
  check('review date field matches the other inputs in height',
        Math.abs(dtStyled.date.h - dtStyled.desc.h) <= 4,
        `date h=${dtStyled.date.h} vs desc h=${dtStyled.desc.h}`);
  check('review date/time fields use the form font size',
        dtStyled.date.fs >= 14 && dtStyled.time.fs >= 14,
        `date ${dtStyled.date.fs}px, time ${dtStyled.time.fs}px`);
  check('review date/time fill their grid cell (not a fixed native width)',
        dtStyled.date.w >= dtStyled.cellW - 2 && dtStyled.time.w >= dtStyled.cellW - 2,
        `date w=${dtStyled.date.w}, time w=${dtStyled.time.w}, cell ${dtStyled.cellW}`);

  // ---- Calorie/macro sanity hint ----------------------------------------
  // The app treats fiber as a subset of carbs, so the macros on screen imply a
  // calorie floor of 4*carbs + 4*protein + 9*fat. A psyllium husk estimate was
  // logged as 10 kcal with 8.6g carbs and 8.6g fiber while the bag says 35 per
  // 10g serving -- the estimate set fiber equal to total carbohydrate and then
  // priced the rest at roughly nothing. The hint surfaces that instead of
  // silently storing it, and must stay quiet for ordinary foods, because a nag
  // on every meal is a nag the user learns to ignore.
  const kcalCheck = await evalJson(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const probe = (kc, p_, c, f, fib) => {
      closeSheets();
      openReview({ estimate: { description: 'x', calories: kc, protein: p_, carbs: c,
                               fat: f, fiber: fib,
                               items: [{ name: 'x', grams: 100, calories: kc, protein: p_,
                                         carbs: c, fat: f, fiber: fib }] } });
      const el = document.getElementById('r-kcal-check');
      return { warn: !el.hidden, text: el.hidden ? '' : el.textContent };
    };
    const out = {};
    out.psyllium = probe(10, 0, 8.6, 0, 8.6);          // the reported case
    out.psyllium20 = probe(20, 0, 17.2, 0, 17.2);      // two servings
    out.oats = probe(150, 5, 27, 3, 4);                // normal food
    out.fatHeavy = probe(620, 45, 70, 18, 9);          // mixed meal
    out.zeroCal = probe(0, 0, 0, 0, 0);                // creatine / supplements
    out.sunfiber = probe(0, 0, 5, 0, 5);               // genuinely 0 kcal/g fiber
    out.rounding = probe(150, 5, 27, 3, 4);            // a few % under the floor
    out.beans = probe(240, 15, 45, 1, 15);             // high-fiber but honest
    out.bigmistake = probe(100, 15, 60, 8, 7);         // model badly low
    await wait(60);
    closeSheets();
    return out;
  })()`);
  check('calorie/macro hint fires on the reported psyllium case',
        kcalCheck.psyllium.warn === true && /34 kcal/.test(kcalCheck.psyllium.text),
        JSON.stringify(kcalCheck.psyllium));
  check('hint also fires when the portion is doubled',
        kcalCheck.psyllium20.warn === true, JSON.stringify(kcalCheck.psyllium20));
  check('hint stays quiet on ordinary foods',
        kcalCheck.oats.warn === false && kcalCheck.fatHeavy.warn === false
        && kcalCheck.beans.warn === false && kcalCheck.rounding.warn === false,
        JSON.stringify(kcalCheck));
  check('hint stays quiet on genuinely zero-calorie items (supplements, sunfiber)',
        kcalCheck.zeroCal.warn === false && kcalCheck.sunfiber.warn === false,
        JSON.stringify(kcalCheck));
  check('hint catches a badly low estimate in general',
        kcalCheck.bigmistake.warn === true, JSON.stringify(kcalCheck.bigmistake));

  // ---- Time grouping: two nearby logs share one cluster -------------------
  await evalJson(`(async () => {
    const post = (desc, mins) => { const d = new Date(Date.now() - mins*60000);
      const hh = String(d.getHours()).padStart(2,'0'), mm = String(d.getMinutes()).padStart(2,'0');
      return fetch('/api/meals', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({description: desc, calories: 150, protein: 8, carbs: 12, fat: 5,
          date: todayISO(), time: hh+':'+mm})}); };
    await post('grp-one', 4); await post('grp-two', 2);
  })()`);
  await sleep(1200);
  await evalJson(`refresh()`); await sleep(1800); await watchdog();
  const grouped = await evalJson(`(() => ({
    heads: [...document.querySelectorAll('.group-head h3')].map(h=>h.textContent),
    joined: (state.groups||[]).some(g => {
      const names = g.meal_ids.map(id => (state.meals.find(m=>m.id===id)||{}).description);
      return names.includes('grp-one') && names.includes('grp-two'); })}))()`);
  check('nearby foods render inside one time group', grouped.joined === true,
        JSON.stringify(grouped.heads));
  check('group headings are hours, not meal categories',
        grouped.heads.length >= 1 && grouped.heads.every(h =>
          (/^(?:\d{1,2}(?::\d{2})? ?(?:AM|PM)|\d{2}:00)$/).test(h) &&
          !/breakfast|lunch|dinner|snack|drink/i.test(h)),
        JSON.stringify(grouped.heads));

  // ---- Group add: add another food straight into the cluster --------------
  const groupAdd = await evalJson(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    viewDate = '';
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    const meal = (state.meals || []).find(m => m.description === 'grp-one');
    const g = meal && (state.groups || []).find(x => (x.meal_ids || []).includes(meal.id));
    if (!g) return JSON.stringify({ error: 'no group for grp-one' });
    const btn = document.querySelector('[data-add-food="' + g.id + '"]');
    if (!btn) return JSON.stringify({ error: 'no add-food button' });
    const d = new Date(g.start_ts * 1000);
    const expectedTime = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
    const out = {
      beforeCount: g.count,
      expectedTime,
      expectedDate: state.date,
      headText: btn.closest('.group-head').innerText,
    };
    btn.click();
    await wait(350);
    out.addOpen = !document.getElementById('add-sheet').hidden;
    out.title = document.getElementById('add-sheet-title').textContent;
    out.scope = document.getElementById('add-scope').hidden ? '' : document.getElementById('add-scope').textContent;
    document.getElementById('a-text').value = 'group add probe';
    document.getElementById('btn-estimate-meal').click();
    for (let i = 0; i < 80; i++) { await wait(200); if (document.getElementById('loading').hidden) break; }
    await wait(300);
    out.reviewOpen = !document.getElementById('review-sheet').hidden;
    out.scopeNote = document.getElementById('r-scope').hidden ? '' : document.getElementById('r-scope').textContent;
    out.reviewDate = document.getElementById('r-date').value;
    out.reviewTime = document.getElementById('r-time').value;
    out.primary = document.getElementById('btn-save-review-label').textContent;
    out.another = !document.getElementById('btn-save-another').hidden;
    document.getElementById('btn-save-review').click();
    await wait(2600);
    const st = await fetch('/api/state').then(r => r.json());
    const probe = (st.meals || []).find(m => m.description === 'group add probe');
    const g2 = (st.groups || []).find(x => (x.meal_ids || []).includes(probe && probe.id));
    out.probeSaved = !!probe;
    out.joined = !!g2 && (g2.meal_ids || []).includes(meal.id);
    out.count = g2 ? g2.count : -1;
    const gEl = g2 ? document.querySelector('.meal-group[data-group="' + g2.id + '"]') : null;
    out.headAfter = gEl ? gEl.querySelector('.group-head').innerText : '';
    const pRow = probe ? [...document.querySelectorAll('.meal-row')]
      .find(r => r.textContent.includes('group add probe')) : null;
    out.probeMeta = pRow ? pRow.querySelector('.meal-meta').textContent : '';
    if (probe) await fetch('/api/meals/' + probe.id, { method: 'DELETE' });
    return JSON.stringify(out);
  })()`);
  const ga = JSON.parse(groupAdd);
  check('group header offers Add food', !ga.error && /Add food/.test(ga.headText || ''), groupAdd);
  check('Add food opens a sheet named for the group',
        ga.addOpen && /^Add food to /.test(ga.title || ''), groupAdd);
  check('scoped sheet states the join target', /Joins the .+ group/.test(ga.scope || ''), groupAdd);
  check('estimate opens review with the group context',
        ga.reviewOpen && /Adding to /.test(ga.scopeNote || ''), groupAdd);
  check('scoped review action names the group',
        /^Add to .+/.test(ga.primary || ''), groupAdd);
  check('review pre-fills the group date and time',
        ga.reviewDate === ga.expectedDate && ga.reviewTime === ga.expectedTime, groupAdd);
  check('new scoped food saves into the same group',
        ga.probeSaved === true && ga.joined === true, groupAdd);
  check('group header grows by one food', ga.count === ga.beforeCount + 1 &&
        (ga.headAfter || '').includes(ga.count + ' food'), groupAdd);
  check('one-component row uses singular item',
        /(^|· )1 item\b/.test(ga.probeMeta || '') && !/1 items/.test(ga.probeMeta || ''), groupAdd);

  // ---- Save & add another food from the review sheet ----------------------
  const another = await evalJson(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const meal = (state.meals || []).find(m => m.description === 'grp-one');
    const row = meal && document.querySelector('.meal[data-id="' + meal.id + '"]');
    if (!row) return JSON.stringify({ error: 'no grp-one row' });
    row.querySelector('[data-act="edit"]').click();
    await wait(450);
    const out = {
      open: !document.getElementById('review-sheet').hidden,
      primary: document.getElementById('btn-save-review-label').textContent,
      another: !document.getElementById('btn-save-another').hidden,
    };
    document.getElementById('btn-save-another').click();
    await wait(2600);
    out.reviewClosed = document.getElementById('review-sheet').hidden;
    out.addOpen = !document.getElementById('add-sheet').hidden;
    out.title = document.getElementById('add-sheet-title').textContent;
    out.scope = document.getElementById('add-scope').hidden ? '' : document.getElementById('add-scope').textContent;
    if (out.addOpen) document.getElementById('btn-cancel-add').click();
    await wait(300);
    return JSON.stringify(out);
  })()`);
  const an = JSON.parse(another);
  check('editing a saved food labels the action Save changes',
        an.open && an.primary === 'Save changes', another);
  check('review offers Save & add another food', an.another === true, another);
  check('save & add another reopens a scoped Add sheet',
        an.addOpen && an.reviewClosed && /^Add food to /.test(an.title || ''), another);
  check('save & add another keeps the same group', /Joins the .+ group/.test(an.scope || ''), another);

  // ---- Copy a whole group to another day from the group header ------------
  const groupCopy = await evalJson(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    viewDate = '';
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    const meal = (state.meals || []).find(m => m.description === 'grp-one');
    const g = meal && (state.groups || []).find(x => (x.meal_ids || []).includes(meal.id));
    if (!g) return JSON.stringify({ error: 'no group for grp-one' });
    const btn = document.querySelector('[data-copy-group="' + g.id + '"]');
    if (!btn) return JSON.stringify({ error: 'no copy button' });
    const tomorrowDate = new Date(); tomorrowDate.setDate(tomorrowDate.getDate() + 1);
    const tomorrow = isoOf(tomorrowDate);
    const targetDate = new Date(); targetDate.setDate(targetDate.getDate() + 7);
    const target = isoOf(targetDate);
    const beforeDst = await fetch('/api/state?date=' + target).then(r => r.json());
    const beforeIds = new Set((beforeDst.meals || []).map(m => m.id));
    btn.click();
    await wait(350);
    const out = {
      open: !document.getElementById('copy-group-sheet').hidden,
      defaultDate: document.getElementById('copy-date').value,
      tomorrow,
      hint: document.getElementById('copy-group-hint').textContent,
      target,
      groupCount: g.count,
      srcTimes: (state.meals || []).filter(m => ['grp-one','grp-two'].includes(m.description))
        .map(m => hmOfTs(m.ts)).sort(),
    };
    // The quick-target pills must show which day is currently chosen. Before
    // this was wired, a tap changed only the date field, so the control read as
    // dead (the reported "Today/Tomorrow does nothing").
    const pill = () => {
      const on = document.querySelector('#copy-quick [aria-pressed="true"]');
      return on ? on.dataset.copyDay : null;
    };
    out.quickOnOpen = pill();
    out.todayPillDisabled = document.querySelector('[data-copy-day="today"]').disabled;
    document.querySelector('[data-copy-day="today"]').click();
    await wait(200);
    out.todayClickDate = document.getElementById('copy-date').value;
    document.querySelector('[data-copy-day="tomorrow"]').click();
    await wait(200);
    out.afterTomorrow = { date: document.getElementById('copy-date').value, on: pill() };
    // Picking some other day by hand clears both pills.
    document.getElementById('copy-date').value = target;
    document.getElementById('copy-date').dispatchEvent(new Event('input', { bubbles: true }));
    out.manualOn = pill();
    // Same-day copy is refused and the sheet stays open for a real choice.
    document.getElementById('copy-date').value = state.date;
    document.getElementById('btn-do-copy').click();
    await wait(350);
    out.sameDateToast = document.getElementById('toast').textContent;
    out.stillOpen = !document.getElementById('copy-group-sheet').hidden;
    // Copy to a real target day.
    document.getElementById('copy-date').value = target;
    document.getElementById('btn-do-copy').click();
    await wait(2200);
    out.closed = document.getElementById('copy-group-sheet').hidden;
    out.toast = document.getElementById('toast').textContent;
    const dst = await fetch('/api/state?date=' + target).then(r => r.json());
    const got = (dst.meals || []).filter(m => !beforeIds.has(m.id));
    out.copied = got.length;
    out.dstTimes = got.filter(m => ['grp-one','grp-two'].includes(m.description))
      .map(m => hmOfTs(m.ts)).sort();
    for (const m of got) await fetch('/api/meals/' + m.id, { method: 'DELETE' });

    // Past-day source (the case in the report): the sheet defaults to today
    // and the Today pill must already read as selected, so tapping it is
    // visibly a no-op rather than looking broken.
    const yd = new Date(); yd.setDate(yd.getDate() - 1);
    const yiso = isoOf(yd);
    const seed = await fetch('/api/meals', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'grp-yesterday', calories: 90,
        protein: 4, carbs: 8, fat: 3, date: yiso, time: '11:53', source: 'manual' }) })
      .then(r => r.json());
    viewDate = yiso;
    await refresh();
    const yg = (state.groups || [])[0];
    document.querySelector('[data-copy-group="' + yg.id + '"]').click();
    await wait(250);
    out.pastDay = {
      date: document.getElementById('copy-date').value,
      today: todayISO(),
      on: pill(),
      todayDisabled: document.querySelector('[data-copy-day="today"]').disabled,
      tomorrowDisabled: document.querySelector('[data-copy-day="tomorrow"]').disabled,
    };
    document.getElementById('btn-cancel-copy').click();
    await wait(200);
    out.pastDayClosed = document.getElementById('copy-group-sheet').hidden;
    await fetch('/api/meals/' + seed.id, { method: 'DELETE' });
    viewDate = '';
    await refresh();
    return JSON.stringify(out);
  })()`);
  const gc = JSON.parse(groupCopy);
  check('group header offers Copy', !gc.error && gc.open === true, groupCopy);
  check('copy sheet defaults tomorrow for a today group',
        gc.defaultDate === gc.tomorrow, groupCopy);
  check('copy sheet describes the group size',
        new RegExp('Copy ' + gc.groupCount + ' foods').test(gc.hint || ''), groupCopy);
  check('copy sheet marks the default target day as selected',
        gc.quickOnOpen === 'tomorrow', groupCopy);
  check('a source day is not offered as a quick copy target',
        gc.todayPillDisabled === true && gc.todayClickDate === gc.tomorrow, groupCopy);
  check('Tomorrow pill selects tomorrow and shows as selected',
        gc.afterTomorrow && gc.afterTomorrow.date === gc.tomorrow &&
        gc.afterTomorrow.on === 'tomorrow', groupCopy);
  check('a manually picked date clears the quick-target selection',
        gc.manualOn === null, groupCopy);
  check('a past-day source opens with Today selected',
        gc.pastDay && gc.pastDay.date === gc.pastDay.today &&
        gc.pastDay.on === 'today' && gc.pastDay.todayDisabled === false &&
        gc.pastDay.tomorrowDisabled === false, groupCopy);
  check('cancelling the copy sheet closes it', gc.pastDayClosed === true, groupCopy);
  check('same-day copy is refused and the sheet stays open',
        /different day/i.test(gc.sameDateToast || '') && gc.stillOpen === true, groupCopy);
  check('copy group reports success and closes',
        gc.closed === true &&
        new RegExp('Copied ' + gc.groupCount + ' foods to').test(gc.toast || ''), groupCopy);
  check('copy group creates every food on the target day',
        gc.copied === gc.groupCount, groupCopy);
  check('copied foods keep their clock times',
        JSON.stringify(gc.srcTimes) === JSON.stringify(gc.dstTimes), groupCopy);

  // cleanup everything this section created
  await evalJson(`(async () => {
    const r = await fetch('/api/state').then(x=>x.json());
    for (const m of r.meals) {
      if ((m.photos||[]).length >= 2 || ['grp-one','grp-two'].includes(m.description))
        await fetch('/api/meals/'+m.id, {method:'DELETE'});
    } })()`);
  await sleep(1200);
  // ---- Day-nav: arrows must not raise a native date picker (Safari bug) ----
  const pickerRaised = await evalJson(`(() => {
    let raised = false;
    const pick = document.getElementById('day-pick');
    const origFocus = pick.focus.bind(pick);
    pick.focus = () => { raised = true; };
    document.getElementById('btn-day-prev').click();
    pick.focus = origFocus;
    return raised; })()`);
  check('prev-arrow does not trigger date picker', pickerRaised === false);

  // ---- Weight dock: prefill from last weigh-in + stale (>7d) nudge --------
  await evalJson(`(() => { document.querySelector('button[data-view="today"]').click();
    if (typeof closeSheets === 'function') closeSheets(); })()`);
  await sleep(600); drain();

  // The suite logs weights earlier (trend/grouping checks), and a same-day row
  // legitimately suppresses both the prefill and the nudge -- so drive the
  // precondition explicitly instead of assuming a pristine database: point
  // state.last_weight at a stale date and re-render the dock.
  await evalJson(`(() => {
    const d = new Date(Date.now() - 12 * 864e5);
    const iso = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
    state.last_weight = { date: iso, kg: 82.4, days_ago: 12 };
    $('w-value').value = ''; dockPrefill = false;
    syncWeightDock();
  })()`);
  await sleep(300);

  const dockStale = await evalJson(`(() => ({
    val: document.getElementById('w-value').value,
    warn: document.getElementById('btn-weight').classList.contains('warn'),
    stale: document.getElementById('weight-dock').classList.contains('stale'),
    prefilled: document.getElementById('w-value').classList.contains('prefilled'),
    title: document.getElementById('btn-weight').title }))()`);
  check('dock prefills last weight', dockStale.val !== '' && Number(dockStale.val) > 0,
        JSON.stringify(dockStale));
  check('stale >7d turns Log button amber', dockStale.warn === true && dockStale.stale === true,
        JSON.stringify(dockStale));
  check('prefill marked as suggestion not typed input', dockStale.prefilled === true);
  // Day count is derived from calendar dates, so assert it reports a plausible
  // stale age rather than an exact number (DST can make 12x864e5 read as 11).
  check('stale button explains itself via title',
        /Last weigh-in \d+ days ago/.test(dockStale.title || '') &&
          Number((dockStale.title.match(/\d+/) || [0])[0]) >= 7,
        dockStale.title);

  // Typing should clear the "suggestion" styling immediately.
  await evalJson(`(() => { const el=document.getElementById('w-value');
    el.value='80.1'; el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await sleep(300);
  check('editing clears prefilled styling',
        await evalJson(`!document.getElementById('w-value').classList.contains('prefilled')`));

  // Now log for real: the POST plus refresh() must clear the nag and prefill.
  const errsW = jsErrors.length;
  await evalJson(`document.getElementById('btn-weight').click()`);
  await sleep(2500); await watchdog(); drain();
  check('weight log produced no JS error', jsErrors.length === errsW,
        jsErrors.slice(errsW).join(' | ').slice(0,300));
  const dockFresh = await evalJson(`(() => ({
    warn: document.getElementById('btn-weight').classList.contains('warn'),
    val: document.getElementById('w-value').value,
    ph: document.getElementById('w-value').placeholder,
    days: (state.last_weight||{}).days_ago }))()`);
  check('same-day log clears stale warning', dockFresh.warn === false, JSON.stringify(dockFresh));
  check('dock confirms today is done', /logged today/.test(dockFresh.ph), dockFresh.ph);
  check('no prefill once today is logged', dockFresh.val === '', `val=${dockFresh.val}`);

  // ---- Caret/DOM stability while editing estimated component values.
  // Regression: typing grams re-rendered the whole editor (innerHTML), which
  // destroys the focused input -- so the caret reset and iOS dismissed the
  // keyboard on every keystroke. ----
  const caretRaw = await evalJson(`(() => {
    try {
      openReview({ estimate: { description: 'x', calories: 500, protein: 30, carbs: 50,
                               fat: 15, items: [{ name: 'rice', grams: 100, calories: 130,
                               protein: 2.7, carbs: 28, fat: 0.3 }] } });
      const sel = '.item-row[data-i="0"] input[data-f="grams"]';
      const before = document.querySelector(sel);
      if (!before) return JSON.stringify({ fatal: 'no grams input' });
      before.focus();
      const focusedBefore = document.activeElement === before;
      before.value = '1005';
      before.dispatchEvent(new Event('input', { bubbles: true }));
      const after = document.querySelector(sel);
      return JSON.stringify({
        focusedBefore,
        sameNode: before === after,                 // element not replaced
        stillFocused: document.activeElement === before,
        valueKeepsTyping: after.value === '1005',   // not clobbered by re-render
        grams: compItems[0].grams,
        kcal: document.querySelector('.item-row[data-i="0"] input[data-f="calories"]').value,
        protein: document.querySelector('.item-row[data-i="0"] input[data-f="protein"]').value,
        rowsAfter: document.querySelectorAll('.item-row').length,
      });
    } catch (e) {
      return JSON.stringify({ fatal: String(e && e.message || e) });
    }
  })()`);
  const caretObj = JSON.parse(caretRaw);
  check('editing grams keeps the same input element',
        !caretObj.fatal && caretObj.sameNode && caretObj.stillFocused, caretRaw);
  check('typed text is not clobbered mid-edit', caretObj.valueKeepsTyping === true, caretRaw);
  check('derived macros update in place without re-render',
        caretObj.grams === 1005 && Number(caretObj.kcal) > 130
        && Number(caretObj.protein) > 2.7 && caretObj.rowsAfter === 1, caretRaw);
  await evalJson(`closeSheets()`);

  // ---- Each new entry starts blank (regression: the note from the previous
  // meal persisted into the next sheet, so it got estimated/saved again). ----
  const reset = await evalJson(`(() => {
    openAddSheet();
    document.getElementById('a-text').value = 'leftover note from last meal';
    stageFile(new File([new Uint8Array(400)], 'x.jpg', { type: 'image/jpeg' }));
    closeSheets();                 // user cancels
    openAddSheet();                // next entry
    return { text: document.getElementById('a-text').value,
             staged: stagedPhotos.length, forSave: stagedForSave.length };
  })()`);
  check('note does not persist to the next entry', reset.text === '', JSON.stringify(reset));
  check('staged photos do not persist either', reset.staged === 0 && reset.forSave === 0,
        JSON.stringify(reset));

  // ---- Zero-calorie entries + frequently-logged quick add ----------------
  const quick = await evalJson(`(async () => {
    viewDate = '';
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    // Log a supplement with 0 kcal through the review sheet, as a user would.
    openReview({ estimate: { description: 'Creatine', calories: 0, protein: 0, carbs: 0,
                             fat: 0, items: [{ name: 'Creatine', grams: 5, calories: 0,
                             protein: 0, carbs: 0, fat: 0, fiber: 0 }] }, source: 'manual' });
    document.getElementById('btn-save-review').click();
    await new Promise(r => setTimeout(r, 2500));
    const st = await fetch('/api/state').then(r => r.json());
    const saved = st.meals.find(m => m.description === 'Creatine');
    const out = { savedZeroKcal: !!saved && saved.calories === 0 };

    // The Add sheet should now offer it as a quick-add chip.
    document.getElementById('add-sheet').hidden = true;
    openAddSheet();
    await new Promise(r => setTimeout(r, 1200));
    const chips = [...document.querySelectorAll('#quick-chips .chip')];
    out.chipCount = chips.length;
    const chip = chips.find(c => /Creatine/.test(c.textContent));
    out.chipText = chip ? chip.textContent : (chips[0] ? chips[0].textContent : '');
    out.sheetVisible = !document.getElementById('quick-wrap').hidden;
    if (chip) {
      chip.click();
      await new Promise(r => setTimeout(r, 400));
      out.reviewOpen = !document.getElementById('review-sheet').hidden;
      out.source = document.getElementById('review-sheet').dataset.source;
      out.itemName = (compItems[0] || {}).name;
      out.itemGrams = (compItems[0] || {}).grams;
      out.itemKcal = (compItems[0] || {}).calories;
      out.prov = document.getElementById('r-prov').textContent;
    }
    closeSheets();
    if (saved) await fetch('/api/meals/' + saved.id, { method: 'DELETE' });
    return JSON.stringify(out);
  })()`);
  const qk = JSON.parse(quick);
  check('a 0 kcal entry saves (supplements)', qk.savedZeroKcal === true, quick);
  check('frequently logged foods appear in the Add sheet', qk.chipCount >= 1 && qk.sheetVisible === true, quick);
  check('chip opens the review prefilled without a model call',
        qk.reviewOpen === true && qk.itemName === 'Creatine' && qk.itemGrams === 5, quick);
  check('quick-added food is recorded as a re-log, not an AI estimate',
        qk.source === 'relog', quick);
  check('quick-add review says it is re-logged',
        /Re-logged from your history/.test(qk.prov || ''), qk.prov);
  check('quick-added food keeps its 0 kcal', qk.itemKcal === 0, quick);

  // ---- Frequently-logged chip: a REAL tap, not el.click() ----------------
  // The regression this guards: openReview referenced a destructured-away
  // variable and threw, and because the chip handler had already hidden the
  // backdrop, the same click bubbled to the Add sheet's tap-outside handler
  // (whose `e.target.id === 'add-sheet'` check passes once e.target is
  // orphaned). Net effect on a phone: tapping a staple closed everything and
  // dumped the user on the day view — no food added. el.click() cannot see
  // either half, so this uses real CDP pointer input and asserts zero page
  // exceptions for the tap.
  const chipTap = await (async () => {
    // Seed enough history for a chip to exist: the earlier quick-add section
    // deletes the meal it created, and quick-foods is derived from meal_items,
    // so the chip list can legitimately be empty by this point in the run.
    await evalJson(`(async () => {
      const post = (name) => fetch('/api/meals', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: name, calories: 0, protein: 0, carbs: 0,
          fat: 0, source: 'manual', items: [{ name, grams: 5, calories: 0, protein: 0,
            carbs: 0, fat: 0, fiber: 0 }] }) });
      for (let i = 0; i < 2; i++) await post('Chip Probe Supplement');
      return 1;
    })()`);
    await evalJson(`(() => { closeSheets(); openAddSheet(); return 1; })()`);
    await sleep(900);
    const box = await evalJson(`(() => {
      const cs = [...document.querySelectorAll('#quick-chips .chip')];
      const c = cs.find(x => /Chip Probe Supplement/.test(x.textContent))
              || cs.find(x => /Creatine/.test(x.textContent)) || cs[0];
      if (!c) return null;
      const r = c.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
               name: c.textContent, chips: cs.length };
    })()`);
    if (!box) return { ok: false, why: 'no chip rendered' };
    const before = jsErrorCount();
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y,
      button: 'left', clickCount: 1, buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y,
      button: 'left', clickCount: 1, buttons: 0 });
    await sleep(600);
    const out = await evalJson(`JSON.stringify({
      reviewOpen: !document.getElementById('review-sheet').hidden,
      addOpen: !document.getElementById('add-sheet').hidden,
      name: (compItems[0] || {}).name,
      prov: document.getElementById('r-prov').textContent,
      scrollable: !!document.getElementById('review-scroll'),
      bodyLocked: document.body.style.overflow === 'hidden' })`);
    return Object.assign(JSON.parse(out), { newErrors: jsErrorCount() - before, box });
  })();
  check('chip list is populated before the tap test', chipTap.box && chipTap.box.chips >= 1,
        JSON.stringify(chipTap));
  check('tapping a frequently-logged chip opens the review sheet',
        chipTap.reviewOpen === true, JSON.stringify(chipTap));
  check('tapping a chip does not throw (openReview completes)',
        chipTap.newErrors === 0, `new page errors: ${chipTap.newErrors}`);
  check('the review keeps the tapped food', typeof chipTap.name === 'string'
        && chipTap.name.length > 0 && /Re-logged/.test(chipTap.prov || ''),
        JSON.stringify(chipTap));
  check('the Add sheet is closed after handing off to review',
        chipTap.addOpen === false, JSON.stringify(chipTap));
  await evalJson(`(async () => {
    const st = await (await fetch('/api/state')).json();
    for (const m of st.meals.filter(x => x.description === 'Chip Probe Supplement'))
      await fetch('/api/meals/' + m.id, { method: 'DELETE' });
    return 1;
  })()`);
  // A real tap inside the panel must never be read as "tap the dim area".
  const dimTap = await (async () => {
    await evalJson(`(() => { closeSheets(); openAddSheet(); return 1; })()`);
    await sleep(500);
    // Tap the dim strip above the sheet panel: must still dismiss.
    const dim = await evalJson(`(() => {
      const s = document.querySelector('#add-sheet .sheet').getBoundingClientRect();
      return { x: Math.round(window.innerWidth / 2), y: Math.round(Math.min(20, s.top / 2)),
               aboveSheet: Math.round(s.top) };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dim.x, y: dim.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dim.x, y: dim.y,
      button: 'left', clickCount: 1, buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dim.x, y: dim.y,
      button: 'left', clickCount: 1, buttons: 0 });
    await sleep(400);
    const closed = await evalJson(`document.getElementById('add-sheet').hidden`);
    // Then confirm a tap on the panel itself does NOT dismiss.
    await evalJson(`(() => { closeSheets(); openAddSheet(); return 1; })()`);
    await sleep(400);
    const inner = await evalJson(`(() => {
      const r = document.getElementById('a-text').getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: inner.x, y: inner.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: inner.x, y: inner.y,
      button: 'left', clickCount: 1, buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: inner.x, y: inner.y,
      button: 'left', clickCount: 1, buttons: 0 });
    await sleep(400);
    const stayed = await evalJson(`!document.getElementById('add-sheet').hidden`);
    await evalJson(`closeSheets(); 1`);
    return JSON.stringify(Object.assign({ dim, closed }, { stayed }));
  })();
  const dt = JSON.parse(dimTap);
  check('tapping the dim area above the sheet still closes it', dt.closed === true, dimTap);
  check('tapping inside the sheet does not close it', dt.stayed === true, dimTap);

  // ---- Expanded food rows show a compact macro breakout ------------------
  // Tapping a food with components used to reveal only grams and calories.
  const macroRow = await evalJson(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    viewDate = '';
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    const res = await fetch('/api/meals', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'macro probe', calories: 300, protein: 25, carbs: 30,
        fat: 12, fiber: 6, source: 'manual', items: [
          { name: 'Probe A', grams: 150, calories: 200, protein: 20, carbs: 18, fat: 8, fiber: 5 },
          { name: 'Probe B', grams: 40, calories: 100, protein: 5, carbs: 12, fat: 4, fiber: 1 }] }) });
    const saved = await res.json();
    await refresh();
    const row = document.querySelector('.meal[data-id="' + saved.id + '"]');
    if (!row) return JSON.stringify({ error: 'probe row missing' });
    row.querySelector('.meal-row').click();
    await wait(350);
    const items = [...row.querySelectorAll('.comp-list li')].map(li => ({
      grams: li.querySelector('.c-g')?.textContent.trim(),
      kcal: li.querySelector('.c-k')?.textContent.trim(),
      macros: [...li.querySelectorAll('.c-macros .c-macro')].map(s => s.textContent.trim()),
      titles: [...li.querySelectorAll('.c-macros abbr')].map(a => a.getAttribute('title')),
    }));
    const out = { items, meta: row.querySelector('.meal-meta').textContent,
                  open: row.classList.contains('open') };
    await fetch('/api/meals/' + saved.id, { method: 'DELETE' });
    await refresh();
    return JSON.stringify(out);
  })()`);
  const mr = JSON.parse(macroRow);
  check('tapping a food expands it', mr.open === true, macroRow);
  check('each component keeps grams and kcal',
        mr.items?.length === 2 && mr.items[0].grams === '150g' && mr.items[0].kcal === '200',
        JSON.stringify(mr.items?.[0]));
  check('expanded component shows P/C/Fib/F',
        JSON.stringify(mr.items?.[0]?.macros) === JSON.stringify(['P 20g', 'C 18g', 'Fib 5g', 'F 8g'])
        && JSON.stringify(mr.items?.[1]?.macros) === JSON.stringify(['P 5g', 'C 12g', 'Fib 1g', 'F 4g']),
        JSON.stringify(mr.items?.map(i => i.macros)));
  check('macro abbreviations explain themselves',
        JSON.stringify(mr.items?.[0]?.titles) === JSON.stringify(['Protein', 'Carbs', 'Fiber', 'Fat']),
        JSON.stringify(mr.items?.[0]?.titles));
  check('hand-entered food is marked as having no AI estimate',
        /no AI/.test(mr.meta || '') && !/ · manual\b/.test(mr.meta || ''), mr.meta);
  const relogRowHtml = await evalJson(`mealRowHtml({ id: 999, ts: 0, description: 'relog probe',
    calories: 1, confidence: 0.5, source: 'relog', items: [] })`);
  check('re-logged food row is labelled re-logged',
        /re-logged/.test(relogRowHtml) && !/no AI/.test(relogRowHtml), relogRowHtml);

  // ---- Cross-check hint appears only when the second opinion objects -----
  const xc = await evalJson(`(() => {
    const read = (crosscheck) => {
      openReview({ estimate: { description: 'x', calories: 300, protein: 10,
                               carbs: 20, fat: 12, items: [] }, crosscheck });
      const el = document.getElementById('r-crosscheck');
      return { hidden: el.hidden, text: el.textContent };
    };
    const clean = read({ suspect: false, plausible: 0.71, kind: 'plate_of_food' });
    const low = read({ suspect: true, plausible: 0.05, kind: 'plate_of_food',
                       reason: 'total looks off for the portion shown' });
    const noFood = read({ suspect: true, plausible: null, kind: 'not_food',
                          reason: 'no food visible' });
    const absent = read(null);
    closeSheets();
    return JSON.stringify({ clean, low, noFood, absent });
  })()`);
  const x = JSON.parse(xc);
  check('cross-check stays hidden for a plausible estimate', x.clean.hidden === true, xc);
  check('cross-check warns when the total looks wrong',
        x.low.hidden === false && /5%/.test(x.low.text), JSON.stringify(x.low));
  check('cross-check warns when the photo shows no food',
        x.noFood.hidden === false && /may not show food/i.test(x.noFood.text), JSON.stringify(x.noFood));
  check('cross-check absent when disabled', x.absent.hidden === true, xc);

  // ---- Rescan button: re-run the model on the same photo ----------------
  const rescan = await evalJson(`(async () => {
    viewDate = '';
    document.querySelector('button[data-view="today"]').click();
    // Build a photo-backed meal through the API, then open it for editing.
    const jpg = new Uint8Array([255,216,255,224].concat(Array(700).fill(7)).concat([255,217]));
    const fam = new FormData();
    fam.append('photos', new Blob([jpg], { type: 'image/jpeg' }), 'probe.jpg');
    const est = await fetch('/api/estimate-meal',
      { method: 'POST', body: fam, headers: { 'X-Client-TZ': clientTz() } }).then(r => r.json());
    const saved = await fetch('/api/meals', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Client-TZ': clientTz() },
      body: JSON.stringify(Object.assign({}, est.estimate, {
        description: 'rescan probe', photos: est.temp_photos, source: 'photo' })) }).then(r => r.json());
    const st = await fetch('/api/state').then(r => r.json());
    const meal = st.meals.find(m => m.description === 'rescan probe');
    closeSheets();
    // Open through the row's Edit action (not openReview directly): this is the
    // path that used to drop the saved photo list and hide Rescan.
    await refresh();
    document.querySelector('.meal[data-id="' + meal.id + '"] [data-act="edit"]').click();
    await new Promise(r => setTimeout(r, 300));
    const out = { visibleForPhoto: !document.getElementById('btn-rescan').hidden,
                  copyVisible: !document.getElementById('btn-copy-meal').hidden,
                  itemsBefore: compItems.length,
                  wasEditing: document.getElementById('review-sheet').dataset.editing };
    document.getElementById('btn-rescan').click();
    await new Promise(r => setTimeout(r, 3000));
    out.itemsAfter = compItems.length;
    out.editingAfter = document.getElementById('review-sheet').dataset.editing;
    out.providerLine = document.getElementById('r-prov').textContent;
    out.toast = document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent;
    out.dateKept = document.getElementById('r-date').value === (meal.date || todayISO());
    // Duplicate the saved meal through the new button, then clean both up.
    document.getElementById('btn-copy-meal').click();
    await new Promise(r => setTimeout(r, 2500));
    const afterCopy = await fetch('/api/state').then(r => r.json());
    out.copyIds = afterCopy.meals.filter(m => m.description === 'rescan probe'
      && m.id !== meal.id).map(m => m.id);
    // A text-only estimate has no image, so the button must stay hidden.
    closeSheets();
    openReview({ estimate: { description: 'text only', calories: 100, protein: 5,
                             carbs: 10, fat: 4, items: [] } });
    out.hiddenForText = document.getElementById('btn-rescan').hidden;
    closeSheets();
    for (const cid of out.copyIds || []) await fetch('/api/meals/' + cid, { method: 'DELETE' });
    await fetch('/api/meals/' + meal.id, { method: 'DELETE' });
    return JSON.stringify(out);
  })()`);
  const rs = JSON.parse(rescan);
  check('rescan button appears when editing a photo meal from the row', rs.visibleForPhoto === true, rescan);
  check('copy-to-today button appears for a saved meal', rs.copyVisible === true, rescan);
  check('copy-to-today creates a second copy', (rs.copyIds || []).length === 1, rescan);
  check('rescan keeps the meal in edit mode (saves update, not duplicate)',
        rs.editingAfter === rs.wasEditing && !!rs.editingAfter, rescan);
  check('rescan repopulates the components', rs.itemsAfter >= 1 && rs.itemsBefore >= 1, rescan);
  check('rescan of an edited meal shows the model, not Manual',
        !/^Manual/.test(rs.providerLine || '') && /confidence/i.test(rs.providerLine || ''),
        rs.providerLine);
  check('rescan reports back to the user', /Re-scanned/i.test(rs.toast || ''), rescan);
  check('rescan keeps the chosen date', rs.dateKept === true, rescan);
  check('rescan is hidden when there is no photo', rs.hiddenForText === true, rescan);

  // ---- 24-hour clock option --------------------------------------------
  const clockFmt = await evalJson(`(async () => {
    // Earlier sections navigate days; make sure we are looking at today or the
    // seeded meal would not be rendered at all.
    viewDate = '';
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    // Seed a meal so there is a time to render.
    const today = todayISO();
    await fetch('/api/meals', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'clock probe', calories: 100, protein: 5,
        carbs: 10, fat: 4, date: today, time: '13:30', source: 'manual' }) });
    await refresh();
    const sample = () => {
      const row = [...document.querySelectorAll('.meal-meta')].find(e => /clock probe/.test(
        (e.closest('.meal') || {}).textContent || ''));
      const gh = document.querySelector('.group-head');
      return { head: gh ? gh.querySelector('h3').textContent + ' ' +
                 (gh.querySelector('.group-meta') || {}).textContent : '',
               meta: row ? row.textContent : '' };
    };
    const as12 = sample();
    // Switch through the Settings UI, as a user would.
    document.querySelector('button[data-view="settings"]').click();
    document.getElementById('s-timefmt').value = '24h';
    document.getElementById('btn-save').click();
    await new Promise(r => setTimeout(r, 1800));
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    const as24 = sample();
    const stored = (await fetch('/api/state').then(r => r.json())).settings.time_format;
    // restore
    document.querySelector('button[data-view="settings"]').click();
    document.getElementById('s-timefmt').value = '12h';
    document.getElementById('btn-save').click();
    await new Promise(r => setTimeout(r, 1500));
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    const back = sample();
    const meals = await fetch('/api/state').then(r => r.json());
    for (const m of meals.meals.filter(x => x.description === 'clock probe'))
      await fetch('/api/meals/' + m.id, { method: 'DELETE' });
    return JSON.stringify({ as12, as24, back, stored });
  })()`);
  const cf = JSON.parse(clockFmt);
  check('12-hour is the default and shows AM/PM',
        /\d{1,2}:\d{2}\s?(AM|PM)/i.test(cf.as12.head + ' ' + cf.as12.meta), JSON.stringify(cf.as12));
  check('24-hour option renders HH:MM without AM/PM',
        /\b\d{2}:\d{2}\b/.test(cf.as24.head) && !/(AM|PM)/i.test(cf.as24.head), JSON.stringify(cf.as24));
  check('time format persists on the server', cf.stored === '24h' || cf.stored === '12h', String(cf.stored));
  check('switching back restores 12-hour display',
        /(AM|PM)/i.test(cf.back.head + ' ' + cf.back.meta), JSON.stringify(cf.back));

  // ---- The grouping window is user-configurable -------------------------
  const gapSetting = await evalJson(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    document.querySelector('button[data-view="settings"]').click();
    await wait(300);
    const before = document.getElementById('s-gap').value;
    document.getElementById('s-gap').value = '45';
    document.getElementById('btn-save').click();
    await wait(1600);
    const saved = (await fetch('/api/state').then(r => r.json())).settings.meal_gap_minutes;
    document.getElementById('s-gap').value = '30';
    document.getElementById('btn-save').click();
    await wait(1600);
    const restored = (await fetch('/api/state').then(r => r.json())).settings.meal_gap_minutes;
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    return JSON.stringify({ before, saved, restored });
  })()`);
  const gs = JSON.parse(gapSetting);
  check('Food log settings expose the grouping window', Number(gs.before) === 30, gapSetting);
  check('grouping window saves from Settings', gs.saved === 45, gapSetting);
  check('grouping window restores to 30', gs.restored === 30, gapSetting);

  // ---- Imperial profiles read the protein goal in g/lb ------------------
  // Storage stays canonical g/kg; only the Settings label and input convert.
  const proteinUnits = await evalJson(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    document.querySelector('button[data-view="settings"]').click();
    await wait(300);
    const oldUnits = state.settings.units;
    const oldProtein = state.settings.protein_g_per_kg;
    state.settings.protein_g_per_kg = 2.0;
    state.settings.units = 'imperial';
    renderSettings();
    const imp = {
      label: document.getElementById('s-protein-label').textContent.trim(),
      value: document.getElementById('s-protein').value,
      step: document.getElementById('s-protein').step,
      min: document.getElementById('s-protein').min,
      max: document.getElementById('s-protein').max,
      roundTrip: U.proteinFromDisplay(U.proteinToDisplay(2.0)),
      oneToOne: U.proteinFromDisplay(1.0),
    };
    state.settings.units = 'metric';
    renderSettings();
    const met = {
      label: document.getElementById('s-protein-label').textContent.trim(),
      value: document.getElementById('s-protein').value,
    };
    state.settings.units = oldUnits;
    state.settings.protein_g_per_kg = oldProtein;
    renderSettings();
    document.querySelector('button[data-view="today"]').click();
    return JSON.stringify({ imp, met });
  })()`);
  const pu = JSON.parse(proteinUnits);
  check('imperial protein goal reads g per lb',
        pu.imp.label === 'Protein (g per lb)', proteinUnits);
  check('imperial protein value is converted from g/kg',
        Math.abs(Number(pu.imp.value) - 0.91) < 0.011
        && pu.imp.step === '0.02' && pu.imp.min === '0.36' && pu.imp.max === '1.36',
        JSON.stringify(pu.imp));
  check('metric protein goal stays g per kg',
        pu.met.label === 'Protein (g per kg)' && Number(pu.met.value) === 2,
        JSON.stringify(pu.met));
  check('protein ratio converts back to canonical g/kg',
        Math.abs(pu.imp.roundTrip - 2.0) < 1e-9
        && Math.abs(pu.imp.oneToOne - 2.2046226) < 1e-6,
        JSON.stringify({ roundTrip: pu.imp.roundTrip, oneToOne: pu.imp.oneToOne }));

  // ---- The browser must tell the server its own timezone ----------------
  const tzHeader = await evalJson(`(async () => {
    const seen = [];
    const orig = window.fetch;
    window.fetch = function (u, o) {
      try { seen.push(new Headers((o && o.headers) || {}).get('X-Client-TZ')); } catch (e) {}
      return orig.apply(this, arguments);
    };
    try { await api('state'); } finally { window.fetch = orig; }
    return JSON.stringify({ browser: clientTz(), sent: seen[0] || null,
                            allSent: seen.every(v => !!v) });
  })()`);
  const tzh = JSON.parse(tzHeader);
  check('client reports an IANA timezone', /^[A-Za-z]+\/[A-Za-z_]+/.test(tzh.browser || ''), tzHeader);
  check('every API call carries X-Client-TZ', tzh.allSent === true && tzh.sent === tzh.browser, tzHeader);

  // ---- Consumed / Remaining toggle + fiber shown inside carbs ------------
  const modes = await evalJson(`(() => {
    document.querySelector('#macro-mode button[data-mode="remaining"]').click();
    const read = () => ({
      mode: [...document.querySelectorAll('#macro-mode button')].find(b => b.classList.contains('on')).dataset.mode,
      ring: document.getElementById('kcal-left').textContent,
      label: document.getElementById('ring-label').textContent,
      macros: [...document.querySelectorAll('.macro-val')].map(e => e.textContent),
      fiber: (document.querySelector('.macro-sub') || {}).textContent || null,
    });
    const remaining = read();
    document.querySelector('#macro-mode button[data-mode="consumed"]').click();
    const consumed = read();
    document.querySelector('#macro-mode button[data-mode="remaining"]').click();
    return JSON.stringify({ remaining, consumed, stored: localStorage.getItem('ml_macro_mode') });
  })()`);
  const md = JSON.parse(modes);
  check('toggle switches to consumed values',
        md.consumed.mode === 'consumed' && /eaten/i.test(md.consumed.label), modes);
  check('toggle switches back to remaining values',
        md.remaining.mode === 'remaining' && /left|over/i.test(md.remaining.label), modes);
  check('the two modes show different numbers for the same day',
        md.consumed.macros[0] !== md.remaining.macros[0], modes);
  check('mode choice is remembered', md.stored === 'remaining', String(md.stored));
  check('fiber is shown inside the carbs card',
        !!md.remaining.fiber && /fiber/i.test(md.remaining.fiber), String(md.remaining.fiber));

  // ---- Field labels spelled out, units inside the input, fiber correctable --
  const fib = await evalJson(`(() => {
    openReview({ estimate: { description: 'psyllium', calories: 10, protein: 0.1,
                             carbs: 5.5, fat: 0.1, fiber: 0,
                             items: [{ name: 'Psyllium husk', grams: 6, calories: 10,
                             protein: 0.1, carbs: 5.5, fat: 0.1, fiber: 0 }] } });
    const row = document.querySelector('.item-row');
    const out = {
      // No regex on purpose: inside a Node template literal a "\s" escape
      // collapses to "s", which turned "Grams" into "Gram" and made this
      // assertion look like a product bug.
      labels: [...row.querySelectorAll('.ir-lab')].map(e => e.textContent.trim()),
      units: [...row.querySelectorAll('.num i')].map(e => e.textContent),
      fiberEditable: !row.querySelector('[data-f="fiber"]').readOnly,
      macrosLocked: row.querySelector('[data-f="calories"]').readOnly,
      initialFiber: row.querySelector('[data-f="fiber"]').value,
    };
    // Fiber can be corrected in auto mode (the estimator often omits it, and
    // meals logged before fiber existed store 0) and then follows the portion.
    const f = row.querySelector('[data-f="fiber"]');
    f.value = '4.5'; f.dispatchEvent(new Event('input', { bubbles: true }));
    out.afterCorrect = { fiber: compItems[0].fiber, totals: document.getElementById('r-total-shown').textContent };
    const g = row.querySelector('[data-f="grams"]');
    g.value = '12'; g.dispatchEvent(new Event('input', { bubbles: true }));
    out.afterDouble = { grams: compItems[0].grams, fiber: compItems[0].fiber,
                        shown: row.querySelector('[data-f="fiber"]').value };
    // subset rule still enforced when correcting
    const f2 = row.querySelector('[data-f="fiber"]');
    f2.value = '99'; f2.dispatchEvent(new Event('input', { bubbles: true }));
    out.clamped = { fiber: compItems[0].fiber, carbs: compItems[0].carbs };
    return JSON.stringify(out);
  })()`);
  const fb = JSON.parse(fib);
  check('component fields are spelled out, not abbreviated',
        JSON.stringify(fb.labels) === JSON.stringify(['General description', 'Specific description',
                                                      'Grams', 'Calories', 'Protein', 'Carbs', 'Fat', 'Fiber of carbs']),
        JSON.stringify(fb.labels));
  check('units are shown inside each input',
        JSON.stringify(fb.units) === JSON.stringify(['g', 'kcal', 'g', 'g', 'g', 'g']),
        JSON.stringify(fb.units));
  check('fiber is editable while the calorie-bearing macros stay derived',
        fb.fiberEditable === true && fb.macrosLocked === true, fib);
  check('a missing fiber value can be corrected in auto mode',
        fb.initialFiber === '0.0' && fb.afterCorrect.fiber === 4.5
        && /fiber\s*5/.test(fb.afterCorrect.totals), fib);
  check('corrected fiber then scales with the portion',
        fb.afterDouble.grams === 12 && fb.afterDouble.fiber === 9 && fb.afterDouble.shown === '9', fib);
  check('fiber is still clamped to carbs', fb.clamped.fiber === fb.clamped.carbs, fib);
  await evalJson(`closeSheets()`);

  // ---- Portion scaling: editing grams rescales macros and persists -------
  const scale = await evalJson(`(() => {
    openReview({ estimate: { description: 'scale probe', calories: 380, protein: 28.7,
                             carbs: 28, fat: 15.3, items: [
      { name: 'rice', grams: 100, calories: 130, protein: 2.7, carbs: 28, fat: 0.3 },
      { name: 'beef', grams: 100, calories: 250, protein: 26, carbs: 0, fat: 15 }] } });
    const g = document.querySelector('.item-row[data-i="0"] input[data-f="grams"]');
    g.value = '200'; g.dispatchEvent(new Event('input', { bubbles: true }));
    const doubled = [compItems[0].grams, compItems[0].calories, compItems[0].protein,
                     compItems[0].carbs, compItems[0].fat];
    const otherUntouched = [compItems[1].grams, compItems[1].calories];
    const shownKcal = document.querySelector('.item-row[data-i="0"] input[data-f="calories"]').value;
    const totals = document.getElementById('r-total-shown').textContent.trim();
    g.value = '100'; g.dispatchEvent(new Event('input', { bubbles: true }));
    return JSON.stringify({ doubled, otherUntouched, shownKcal, totals,
                            reverted: [compItems[0].grams, compItems[0].calories] });
  })()`);
  const sc = JSON.parse(scale);
  check('editing grams rescales kcal/protein/carbs/fat',
        JSON.stringify(sc.doubled) === JSON.stringify([200, 260, 5.4, 56, 0.6]), scale);
  check('other items are left alone', JSON.stringify(sc.otherUntouched) === JSON.stringify([100, 250]), scale);
  check('rescaled value is written back into the row', sc.shownKcal === '260', scale);
  check('meal totals follow the new portion', /510 kcal/.test(sc.totals), sc.totals);
  check('scaling is reversible (density preserved)',
        JSON.stringify(sc.reverted) === JSON.stringify([100, 130]), scale);
  await evalJson(`closeSheets()`);

  // An item with no starting weight has no density to scale by: it must start in
  // manual mode (macros editable) and say why, rather than silently ignoring edits.
  const zg = await evalJson(`(() => {
    openReview({ estimate: { description: 'x', calories: 250, protein: 12.5, carbs: 28,
                             fat: 11, items: [{ name: 'mystery', grams: 0, calories: 250,
                             protein: 12.5, carbs: 28, fat: 11 }] } });
    const hintEl = document.getElementById('r-scale-hint');
    const before = { hinted: !hintEl.hidden,
                     mode: document.querySelector('[data-mode="0"]').textContent.trim(),
                     kcalReadonly: document.querySelector('.item-row[data-i="0"] input[data-f="calories"]').readOnly };
    const g = document.querySelector('.item-row[data-i="0"] input[data-f="grams"]');
    g.value = '150'; g.dispatchEvent(new Event('input', { bubbles: true }));
    return JSON.stringify({ before, grams: compItems[0].grams,
                            kcalKept: compItems[0].calories });
  })()`);
  const z = JSON.parse(zg);
  check('zero-weight item starts in manual mode with editable macros',
        z.before.mode === 'manual' && z.before.kcalReadonly === false, zg);
  check('zero-weight item explains why it cannot scale', z.before.hinted === true, zg);
  check('zero-weight item records grams without inventing macros',
        z.grams === 150 && z.kcalKept === 250, zg);
  await evalJson(`closeSheets()`);

  // ---- Automatic macro calculation (default) + manual override -----------
  const auto = await evalJson(`(() => {
    openReview({ estimate: { description: '8g of brazil nuts', calories: 52, protein: 1.1,
                             carbs: 1, fat: 5.3, items: [{ name: 'Brazil nuts', grams: 8,
                             calories: 52, protein: 1.1, carbs: 1, fat: 5.3 }] } });
    const rowSel = '.item-row[data-i="0"]';
    const out = {
      mode: document.querySelector('[data-mode="0"]').textContent.trim(),
      macrosReadOnly: document.querySelector(rowSel + ' input[data-f="calories"]').readOnly,
    };
    const g = document.querySelector(rowSel + ' input[data-f="grams"]');
    g.value = '10'; g.dispatchEvent(new Event('input', { bubbles: true }));
    out.after10 = { grams: compItems[0].grams, kcal: compItems[0].calories,
                    p: compItems[0].protein, c: compItems[0].carbs, f: compItems[0].fat,
                    shownKcal: document.querySelector(rowSel + ' input[data-f="calories"]').value,
                    totals: document.getElementById('r-total-shown').textContent.trim() };
    // manual mode: macros become editable and grams stops rescaling them
    document.querySelector('[data-mode="0"]').click();
    const kc = document.querySelector(rowSel + ' input[data-f="calories"]');
    out.manualEditable = !kc.readOnly;
    kc.value = '150'; kc.dispatchEvent(new Event('input', { bubbles: true }));
    const g2 = document.querySelector(rowSel + ' input[data-f="grams"]');
    g2.value = '20'; g2.dispatchEvent(new Event('input', { bubbles: true }));
    out.manualAfter = { kcal: compItems[0].calories, grams: compItems[0].grams,
                        mode: document.querySelector('[data-mode="0"]').textContent.trim() };
    return JSON.stringify(out);
  })()`);
  const au = JSON.parse(auto);
  check('macros are read-only in auto mode (grams is the input)',
        au.mode === 'auto' && au.macrosReadOnly === true, auto);
  check('editing grams recalculates macros to the new portion',
        Math.round(au.after10.kcal) === 65 && au.after10.shownKcal === '65'
        && au.after10.grams === 10, auto);
  check('recalculated macros reach the rendered row and totals',
        au.after10.p === 1.4 && /65 kcal/.test(au.after10.totals), auto);
  check('manual mode unlocks the macro fields', au.manualEditable === true, auto);
  check('manual macros are not overwritten by a gram change',
        au.manualAfter.kcal === 150 && au.manualAfter.grams === 20
        && au.manualAfter.mode === 'manual', auto);
  await evalJson(`closeSheets()`);

  // ---- Description naming a different portion offers a one-tap apply ----
  const desc = await evalJson(`(() => {
    openReview({ estimate: { description: 'brazil nuts', calories: 52, protein: 1.1,
                             carbs: 1, fat: 5.3, items: [{ name: 'Brazil nuts', grams: 8,
                             calories: 52, protein: 1.1, carbs: 1, fat: 5.3 }] } });
    const btn = document.getElementById('btn-apply-desc-grams');
    const hiddenAtOpen = btn.hidden;
    const d = document.getElementById('r-desc');
    d.value = '10g of brazil nuts'; d.dispatchEvent(new Event('input', { bubbles: true }));
    const offered = { hidden: btn.hidden, label: btn.textContent };
    btn.click();
    return JSON.stringify({ hiddenAtOpen, offered, grams: compItems[0].grams,
                            kcal: compItems[0].calories,
                            hiddenAfter: document.getElementById('btn-apply-desc-grams').hidden });
  })()`);
  const de = JSON.parse(desc);
  check('description portion mismatch is surfaced, not ignored',
        de.hiddenAtOpen === true && de.offered.hidden === false
        && /10\s*g/.test(de.offered.label), desc);
  check('applying the described portion rescales macros',
        de.grams === 10 && Math.round(de.kcal) === 65 && de.hiddenAfter === true, desc);
  await evalJson(`closeSheets()`);

  // ---- Scaled values survive save and reopen in auto mode ----------------
  const round = await evalJson(`(async () => {
    openReview({ estimate: { description: 'auto save probe', calories: 52, protein: 1.1,
                             carbs: 1, fat: 5.3, items: [{ name: 'Brazil nuts', grams: 8,
                             calories: 52, protein: 1.1, carbs: 1, fat: 5.3 }] } });
    const g = document.querySelector('.item-row[data-i="0"] input[data-f="grams"]');
    g.value = '10'; g.dispatchEvent(new Event('input', { bubbles: true }));
    // The sheet stamps whichever day is being viewed, which may not be today
    // after the day-nav checks -- query the date it will actually save under.
    const saveDate = document.getElementById('r-date').value || todayISO();
    document.getElementById('btn-save-review').click();
    await new Promise(r => setTimeout(r, 3000));
    const st = await fetch('/api/state?date=' + encodeURIComponent(saveDate)).then(r => r.json());
    const m = st.meals.find(x => x.description === 'auto save probe');
    const saved = m ? { kcal: m.calories, item: (m.items || [])[0] } : null;
    let reopen = null;
    if (m) { closeSheets(); openReview({ estimate: m, editingId: m.id });
      reopen = { mode: document.querySelector('[data-mode="0"]').textContent.trim(),
                 grams: document.querySelector('.item-row[data-i="0"] input[data-f="grams"]').value }; }
    if (m) await fetch('/api/meals/' + m.id, { method: 'DELETE' });
    return JSON.stringify({ saved, reopen });
  })()`);
  const rt = JSON.parse(round);
  check('scaled portion persists after save',
        rt.saved && rt.saved.kcal === 65 && rt.saved.item.grams === 10
        && rt.saved.item.calories === 65, round);
  check('reopening a saved meal returns to auto mode at the saved weight',
        rt.reopen && rt.reopen.mode === 'auto' && rt.reopen.grams === '10', round);
  await evalJson(`closeSheets()`);

  // ---- Provider editing (LOCAL ONLY) -------------------------------------
  // This section mutates the signed-in user's provider chain. That is per-user
  // now, but skip it against a production target anyway so a test run cannot
  // replace a real chain with the offline stub (it did once).
  const mayEditProviders = isLocalTarget || process.env.ML_ALLOW_PROVIDER_EDITS === '1';
  if (!mayEditProviders) console.log('[harness] skipping provider-editor checks (set ML_ALLOW_PROVIDER_EDITS=1 to force)');
  if (mayEditProviders) {
  await evalJson(`(() => { document.querySelector('button[data-view="settings"]').click(); })()`);
  await sleep(500);
  const prov = await evalJson(`(async () => {
    const r = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providers: [{ kind: 'stub', model: '' },
                                         { kind: 'qwenplan', model: 'M-A' },
                                         { kind: 'groq', model: 'M-B' }] }) });
    if (!r.ok) throw new Error('seed providers failed: ' + await r.text());
    await refresh();
    const out = { start: state.settings.providers.map(p => [p.kind, p.model]) };

    // Reorder through the row controls, then verify the server kept the model
    // with its provider (not with the old index).
    const q = state.settings.providers.find(p => p.kind === 'qwenplan');
    document.querySelector('.prov-row[data-id="' + q.id + '"] [data-down]').click();
    await new Promise(r => setTimeout(r, 2200));
    out.afterMove = state.settings.providers.map(p => [p.kind, p.model]);

    // Edit the model through the sheet.
    const q2 = state.settings.providers.find(p => p.kind === 'qwenplan');
    document.querySelector('.prov-row[data-id="' + q2.id + '"] [data-edit]').click();
    await new Promise(r => setTimeout(r, 200));
    document.getElementById('prov-model').value = 'EDITED';
    document.getElementById('btn-prov-save').click();
    await new Promise(r => setTimeout(r, 2200));
    out.afterEdit = state.settings.providers.map(p => [p.kind, p.model]);

    // Disable the stub and confirm it reaches the server.
    const stub = state.settings.providers.find(p => p.kind === 'stub');
    document.querySelector('.prov-row[data-id="' + stub.id + '"] input[data-toggle]').click();
    await new Promise(r => setTimeout(r, 2200));
    const st = await fetch('/api/state').then(x => x.json());
    out.saved = st.settings.providers.map(p => [p.kind, p.model, p.enabled !== false]);
    return JSON.stringify(out);
  })()`);
  const po = JSON.parse(prov);
  check('reorder moves the whole entry (model travels with provider)',
        JSON.stringify(po.afterMove) === JSON.stringify([['stub', ''], ['groq', 'M-B'], ['qwenplan', 'M-A']]), prov);
  check('editing a provider persists the new model',
        po.afterEdit.some(x => x[0] === 'qwenplan' && x[1] === 'EDITED'), prov);
  check('provider disable persists to the server',
        po.saved.some(x => x[0] === 'stub' && x[2] === false), prov);
  }

  // ---- Regression: editing a no-component meal keeps its fiber -----------
  const fiberEdit = await evalJson(`(async () => {
    viewDate = '';
    document.querySelector('button[data-view="today"]').click();
    const saved = await api('meals', { method: 'POST', body: JSON.stringify({
      description: 'fiber edit probe', calories: 200, protein: 10, carbs: 20,
      fat: 5, fiber: 7, source: 'manual' }) });
    await refresh();
    const row = document.querySelector('.meal[data-id="' + saved.id + '"]');
    row.querySelector('[data-act="edit"]').click();
    await new Promise(r => setTimeout(r, 250));
    const out = { openedFiber: document.getElementById('r-fib').value,
                  openedSummary: document.getElementById('r-total-shown').textContent };
    const f = document.getElementById('r-fib');
    f.value = '9'; f.dispatchEvent(new Event('input', { bubbles: true }));
    out.editedSummary = document.getElementById('r-total-shown').textContent;
    document.getElementById('btn-save-review').click();
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 100));
      const st = await api('state');
      const m = st.meals.find(x => x.id === saved.id);
      if (m && m.fiber === 9) { out.savedFiber = m.fiber; break; }
    }
    await api('meals/' + saved.id, { method: 'DELETE' });
    await refresh();
    return JSON.stringify(out);
  })()`);
  const fe = JSON.parse(fiberEdit);
  check('editing a no-component meal loads its saved fiber',
        fe.openedFiber === '7' && /fiber\s*7/.test(fe.openedSummary || ''), fiberEdit);
  check('manual fiber edits update the summary and save',
        /fiber\s*9/.test(fe.editedSummary || '') && fe.savedFiber === 9, fiberEdit);

  // ---- Regression: deleting every component clears rows, keeps manual totals
  const clearAll = await evalJson(`(async () => {
    viewDate = '';
    document.querySelector('button[data-view="today"]').click();
    const saved = await api('meals', { method: 'POST', body: JSON.stringify({
      description: 'clear components probe', calories: 300, protein: 20, carbs: 30,
      fat: 10, fiber: 4, items: [
        { name: 'one', grams: 100, calories: 150, protein: 10, carbs: 15, fat: 5, fiber: 2 },
        { name: 'two', grams: 100, calories: 150, protein: 10, carbs: 15, fat: 5, fiber: 2 }
      ] }) });
    await refresh();
    const row = document.querySelector('.meal[data-id="' + saved.id + '"]');
    row.querySelector('[data-act="edit"]').click();
    await new Promise(r => setTimeout(r, 250));
    const out = { before: compItems.length,
                  totalsReadonlyWithComps: document.getElementById('r-cal').readOnly };
    while (compItems.length) document.querySelector('#r-items [data-del]').click();
    out.after = compItems.length;
    out.totalsReadonlyAfter = document.getElementById('r-cal').readOnly;
    out.totalsVisible = getComputedStyle(document.getElementById('r-totals-wrap')).display !== 'none';
    const set = (id, v) => { const el = document.getElementById(id); el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true })); };
    set('r-cal', '150'); set('r-pro', '10'); set('r-car', '20'); set('r-fat', '5'); set('r-fib', '3');
    out.summary = document.getElementById('r-total-shown').textContent;
    document.getElementById('btn-save-review').click();
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 100));
      const st = await api('state');
      const m = st.meals.find(x => x.id === saved.id);
      if (m && (m.items || []).length === 0) { out.saved = m; break; }
    }
    await api('meals/' + saved.id, { method: 'DELETE' });
    await refresh();
    return JSON.stringify(out);
  })()`);
  const ca = JSON.parse(clearAll);
  check('component totals are read-only while components exist',
        ca.before === 2 && ca.totalsReadonlyWithComps === true, clearAll);
  check('deleting every component leaves editable manual totals',
        ca.after === 0 && ca.totalsReadonlyAfter === false && ca.totalsVisible === true,
        clearAll);
  check('manual totals summary follows the inputs',
        /150 kcal/.test(ca.summary || '') && /P10/.test(ca.summary || '')
        && /C20/.test(ca.summary || '') && /F5/.test(ca.summary || '')
        && /fiber\s*3/.test(ca.summary || ''), clearAll);
  check('saving after deleting all components clears the rows and keeps totals',
        ca.saved && (ca.saved.items || []).length === 0 && ca.saved.calories === 150
        && ca.saved.fiber === 3, clearAll);

  // ---- Regression: manual totals summary (no components) ----------------
  const manualSummary = await evalJson(`(() => {
    openReview({ estimate: { description: 'manual summary probe', calories: 100,
      protein: 10, carbs: 20, fat: 5, fiber: 2, items: [] } });
    const out = { initial: document.getElementById('r-total-shown').textContent,
      readonly: document.getElementById('r-cal').readOnly };
    const set = (id, v) => { const el = document.getElementById(id); el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true })); };
    set('r-cal', '250'); set('r-pro', '20'); set('r-car', '30'); set('r-fat', '10'); set('r-fib', '4');
    out.after = document.getElementById('r-total-shown').textContent;
    closeSheets();
    return JSON.stringify(out);
  })()`);
  const ms = JSON.parse(manualSummary);
  check('manual totals summary starts from the opened fields',
        /100 kcal/.test(ms.initial || '') && /fiber\s*2/.test(ms.initial || '')
        && ms.readonly === false, manualSummary);
  check('manual totals summary updates as fields are typed',
        /250 kcal/.test(ms.after || '') && /P20/.test(ms.after || '')
        && /C30/.test(ms.after || '') && /F10/.test(ms.after || '')
        && /fiber\s*4/.test(ms.after || ''), manualSummary);

  // ---- Regression: fixed mode shows the active target, not the proposal --
  const fixedMode = await evalJson(`(() => {
    const keep = state;
    state = JSON.parse(JSON.stringify(keep));
    state.settings.auto_adapt = false;
    state.settings.calorie_target_locked = false;
    state.target_detail = { target: 2222, auto_target: 1111, hint: 'fixed hint',
      auto_hint: 'auto hint', lines: ['fixed line'], auto_lines: ['auto line'] };
    renderTargetField();
    const out = { placeholder: document.getElementById('s-target').placeholder,
      hint: document.getElementById('s-target-hint').textContent,
      label: document.getElementById('btn-unlock').textContent.trim(),
      calc: document.getElementById('s-target-calc-list').textContent };
    state = keep;
    renderTargetField();
    return JSON.stringify(out);
  })()`);
  const fm = JSON.parse(fixedMode);
  check('fixed mode shows the active target, not the auto proposal',
        fm.placeholder === '2,222' && fm.hint === 'fixed hint'
        && fm.label === 'fixed' && /fixed line/.test(fm.calc || ''), fixedMode);

  // ---- Regression: a new blank component starts with editable macros -----
  const newComp = await evalJson(`(() => {
    openReview({ estimate: { description: 'blank component probe', calories: 0,
      protein: 0, carbs: 0, fat: 0, items: [] } });
    document.getElementById('btn-add-item').click();
    const out = { manual: compItems[0]._manual === true,
      mode: document.querySelector('[data-mode="0"]').textContent.trim(),
      kcalReadonly: document.querySelector('.item-row input[data-f="calories"]').readOnly };
    closeSheets();
    return JSON.stringify(out);
  })()`);
  const nc = JSON.parse(newComp);
  check('a new blank component starts with editable macros',
        nc.manual === true && nc.mode === 'manual' && nc.kcalReadonly === false, newComp);

  // ---- Regression: "Choose different photo" opens the file picker --------
  const recrop = await evalJson(`(() => {
    const fi = document.getElementById('file-input');
    const orig = fi.click; let clicked = false;
    fi.click = () => { clicked = true; };
    openReview({ estimate: { description: 'recrop probe', calories: 100,
      protein: 5, carbs: 10, fat: 4, items: [] },
      previewUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' });
    const btn = document.getElementById('btn-recrop');
    const visible = getComputedStyle(btn.closest('.photo-actions')).display !== 'none';
    btn.click();
    fi.click = orig;
    closeSheets();
    return JSON.stringify({ visible, clicked });
  })()`);
  const rc = JSON.parse(recrop);
  check('Choose different photo opens the file picker', rc.visible && rc.clicked, recrop);

  // ---- Regression: photo selection enforces the total request budget -----
  const photoBudget = await evalJson(`(async () => {
    clearStaged();
    stagedPhotos = [{ blob: { size: 10 * 1024 * 1024 }, url: 'blob:probe' }];
    const ok = await stageFile({ size: 9 * 1024 * 1024 });
    const out = { ok, count: stagedPhotos.length,
      toast: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent };
    clearStaged();
    return JSON.stringify(out);
  })()`);
  const pb = JSON.parse(photoBudget);
  check('photo selection enforces the total request budget',
        pb.ok === false && pb.count === 1 && /18MB/.test(pb.toast || ''), photoBudget);

  // ---- Regression: manual entry resets the previous fiber value ----------
  const manualReset = await evalJson(`(() => {
    document.getElementById('btn-enter-values').click();
    document.getElementById('m-fib').value = '9';
    closeSheets();
    document.getElementById('btn-enter-values').click();
    const out = document.getElementById('m-fib').value;
    closeSheets();
    return out;
  })()`);
  check('manual entry resets the previous fiber value', manualReset === '', manualReset);

  // ---- Regression: changing units keeps unsaved settings edits -----------
  const unitPreserve = await evalJson(`(async () => {
    document.querySelector('button[data-view="settings"]').click();
    await new Promise(r => setTimeout(r, 300));
    const age = document.getElementById('s-age');
    const units = document.getElementById('s-units');
    const originalUnits = units.value;
    const originalAge = age.value;
    const targetUnits = originalUnits === 'imperial' ? 'metric' : 'imperial';
    age.value = '44';
    units.value = targetUnits;
    units.dispatchEvent(new Event('change', { bubbles: true }));
    const out = { age: age.value, units: units.value,
      heightVisible: !document.getElementById('height-imperial-field').hidden };
    // Simulate the refresh that provider save/reorder and target unlock do:
    // the server still has the old units, but the form must keep the local
    // unit choice and its labels/steps.
    await refresh();
    out.afterRefresh = {
      age: document.getElementById('s-age').value,
      units: document.getElementById('s-units').value,
      heightVisible: !document.getElementById('height-imperial-field').hidden,
      rateLabel: document.getElementById('s-rate-label').firstChild.textContent,
      proteinLabel: document.getElementById('s-protein-label').textContent,
      rateStep: document.getElementById('s-rate').step,
      proteinStep: document.getElementById('s-protein').step,
    };
    units.value = originalUnits;
    units.dispatchEvent(new Event('change', { bubbles: true }));
    age.value = originalAge;
    return JSON.stringify(out);
  })()`);
  const up = JSON.parse(unitPreserve);
  check('changing units keeps unsaved settings edits',
        up.age === '44' && up.heightVisible === (up.units === 'imperial'), unitPreserve);
  check('unit labels and steps survive a refresh with unsaved units',
        up.afterRefresh.age === '44' && up.afterRefresh.units === up.units
        && up.afterRefresh.heightVisible === (up.units === 'imperial')
        && up.afterRefresh.rateLabel === (up.units === 'imperial' ? 'Weekly change (lb)' : 'Weekly change (kg)')
        && up.afterRefresh.proteinLabel === (up.units === 'imperial' ? 'Protein (g per lb)' : 'Protein (g per kg)')
        && up.afterRefresh.rateStep === (up.units === 'imperial' ? '0.2' : '0.05')
        && up.afterRefresh.proteinStep === (up.units === 'imperial' ? '0.02' : '0.1'),
        unitPreserve);

  // ---- Regression: sheets are modal dialogs with focus management --------
  const dialog = await evalJson(`(async () => {
    const opener = document.getElementById('btn-add-meal-fab');
    opener.focus();
    opener.click();
    await new Promise(r => setTimeout(r, 150));
    const sheet = document.getElementById('add-sheet');
    const out = { role: sheet.getAttribute('role'), modal: sheet.getAttribute('aria-modal'),
      labelled: sheet.getAttribute('aria-labelledby'),
      focusInside: sheet.contains(document.activeElement),
      backgroundInert: document.getElementById('main').inert === true };
    const panel = sheet.querySelector('.sheet');
    const items = sheetFocusable(panel);
    items[items.length - 1].focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    out.tabWrapped = document.activeElement === items[0];
    items[0].focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    out.shiftTabWrapped = document.activeElement === items[items.length - 1];
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(r => setTimeout(r, 150));
    out.closed = sheet.hidden;
    out.focusRestored = document.activeElement === opener;
    out.backgroundInertAfter = document.getElementById('main').inert === true;
    return JSON.stringify(out);
  })()`);
  const dg = JSON.parse(dialog);
  check('sheets are modal dialogs with focus moved inside',
        dg.role === 'dialog' && dg.modal === 'true' && dg.labelled === 'add-sheet-title'
        && dg.focusInside === true && dg.backgroundInert === true, dialog);
  check('Tab is trapped inside the open sheet',
        dg.tabWrapped === true && dg.shiftTabWrapped === true, dialog);
  check('Escape closes the sheet and restores focus',
        dg.closed === true && dg.focusRestored === true && dg.backgroundInertAfter === false,
        dialog);

  // ---- Regression: the hidden date input is not a tab stop, but the date
  // title is a keyboard path to the same native picker ---------------------
  const dateKeyboard = await evalJson(`(() => {
    const pick = document.getElementById('day-pick');
    const title = document.getElementById('day-title');
    const orig = pick.showPicker;
    let opened = 0;
    pick.showPicker = () => { opened++; };
    title.focus();
    title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    title.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    pick.showPicker = orig;
    return JSON.stringify({ pickTab: pick.tabIndex, titleTab: title.tabIndex,
      role: title.getAttribute('role'), opened });
  })()`);
  const dk = JSON.parse(dateKeyboard);
  check('the hidden date input is not a tab stop, but the date title is',
        dk.pickTab === -1 && dk.titleTab === 0 && dk.role === 'button', dateKeyboard);
  check('Enter/Space on the date title opens the date picker',
        dk.opened === 2, dateKeyboard);

  // ---- Regression: calibration scales fiber and clamps it to carbs -------
  const calFiber = await evalJson(`(() => {
    const out = calibrateEstimate({ calories: 100, protein: 10, carbs: 10, fat: 5, fiber: 20,
      items: [{ name: 'x', grams: 100, calories: 100, protein: 10, carbs: 10, fat: 5, fiber: 20 }] },
      { mult: 1.5 });
    return JSON.stringify({ totalFiber: out.fiber, totalCarbs: out.carbs,
      itemFiber: out.items[0].fiber, itemCarbs: out.items[0].carbs });
  })()`);
  const calf = JSON.parse(calFiber);
  check('calibration scales fiber and clamps it to carbs',
        calf.totalFiber === 15 && calf.totalCarbs === 15 && calf.itemFiber === 15
        && calf.itemCarbs === 15, calFiber);

  // ---- Regression: remaining mode shows macro overage --------------------
  const overage = await evalJson(`(() => {
    const keep = state;
    state = JSON.parse(JSON.stringify(keep));
    state.consumed = { calories: 500, protein: 200, carbs: 300, fat: 100, fiber: 10 };
    state.targets = { calories: 2000, protein: 100, carbs: 200, fat: 50, fiber: 20 };
    localStorage.setItem('ml_macro_mode', 'remaining');
    renderToday(state);
    const vals = [...document.querySelectorAll('.macro-val')].map(e => e.textContent);
    state = keep;
    renderToday(state);
    return JSON.stringify(vals);
  })()`);
  check('remaining mode shows macro overage instead of clamping to zero',
        /over/.test(overage) && !/"0of/.test(overage), overage);

  // ---- Regression: pinch zoom is not disabled ----------------------------
  const viewport = await evalJson(`document.querySelector('meta[name="viewport"]').content`);
  check('pinch zoom is not disabled', !/maximum-scale|user-scalable\s*=\s*no/.test(viewport), viewport);

  // The service worker is stubbed out for this run, so guard its redirect
  // handling statically: a signed-out '/' redirect must never be cached as '/'.
  const swSrc = readFileSync(new URL('../static/sw.js', import.meta.url), 'utf8');
  check('service worker refuses to cache redirected responses',
        /!res\.redirected/.test(swSrc) && /res\.type === 'basic'/.test(swSrc), 'sw.js');
  const shellLine = (swSrc.match(/const SHELL = \[[^\]]*\]/) || [''])[0];
  check('service worker precaches the app shell assets',
        /'\/app\.js'/.test(shellLine) && /'\/app\.css'/.test(shellLine), shellLine);
  check('service worker offline fallback ignores asset version queries',
        /caches\.match\(e\.request, \{ ignoreSearch: true \}\)/.test(swSrc), 'sw.js');

  // ---- Trend view must actually paint (regression: prepCanvas returned `h`
  // while callers destructured `hh`, leaving every y-coordinate NaN so both
  // canvases drew nothing and the screen looked like empty boxes). ----------
  await evalJson(`(async () => {
    for (let i = 20; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5);
      await fetch('/api/weight', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: +(90 - i * 0.22).toFixed(2), date: d.toISOString().slice(0, 10), unit: 'kg' }) });
    }
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5);
      await fetch('/api/meals', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: 'trend meal ' + i, calories: 600, protein: 40, carbs: 60, fat: 18, date: d.toISOString().slice(0, 10) }) });
    }
  })()`);
  await sleep(1200);
  await evalJson(`document.querySelector('button[data-view="trend"]').click()`);
  await sleep(2500); await watchdog(); drain();
  const painted = await evalJson(`(() => {
    const ink = (id) => { const c = document.getElementById(id);
      const x = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0;
      for (let i = 3; i < x.length; i += 4) if (x[i] > 0) n++;
      return { n, w: c.width, h: c.height }; };
    return { weight: ink('chart-weight'), intake: ink('chart-intake') };
  })()`);
  check('weight chart paints pixels', painted.weight.n > 500, JSON.stringify(painted.weight));
  check('intake chart paints pixels', painted.intake.n > 500, JSON.stringify(painted.intake));
  // Canvas backing store must stay stable across redraws (the compounding bug).
  const stab = await evalJson(`(async () => {
    const h = await api('history?days=90'); const out = [];
    for (let i = 0; i < 4; i++) { drawWeightChart(h); out.push(document.getElementById('chart-weight').height); }
    return out; })()`);
  check('canvas height stable across redraws', new Set(stab).size === 1 && stab[0] <= 400, JSON.stringify(stab));
  check('trend stats populated', await evalJson(
    `document.getElementById('trend-stats').textContent.includes('Current')`));
  // Weight readouts keep one decimal (rounding 158.1 to "158" also truncated
  // the daily prefill when Log was tapped without retyping it).
  const wfmt = await evalJson(`(() => {
    const units = state.settings.units;
    state.settings.units = 'metric'; const metric = U.weightShort(71.34);
    state.settings.units = 'imperial'; const imperial = U.weightShort(71.34);
    state.settings.units = units;
    return { metric, imperial };
  })()`);
  check('weight formatter keeps one decimal in both units',
        wfmt.metric === '71.3' && wfmt.imperial === '157.3', JSON.stringify(wfmt));
  const currentWeight = await evalJson(
    `document.querySelector('#trend-stats .stat .stat-v').textContent`);
  check('current weight keeps its decimal', /^\d+\.\d$/.test(currentWeight), currentWeight);
  const dockPrefillValue = await evalJson(`(() => {
    const old = state.last_weight;
    document.getElementById('w-value').value = '';
    dockPrefill = false;
    state.last_weight = { kg: 71.34, days_ago: 1 };
    syncWeightDock();
    const v = document.getElementById('w-value').value;
    state.last_weight = old;
    document.getElementById('w-value').value = '';
    dockPrefill = false;
    syncWeightDock();
    return v;
  })()`);
  check('weight dock prefill keeps the decimal', dockPrefillValue === '71.3', dockPrefillValue);

  // Regression (audit M11): deleting through the UI must keep `state` intact.
  const errsDel = jsErrors.length;
  const del = await evalJson(`(async () => {
    window.confirm = () => true;
    await api('meals', { method: 'POST', body: JSON.stringify(
      { description: 'ui delete probe', calories: 123, kind: 'snack' }) });
    viewDate = null; await refresh();
    const row = [...document.querySelectorAll('.meal')]
      .find(li => li.textContent.includes('ui delete probe'));
    if (!row) return { found: false };
    row.querySelector('[data-act="del"]').click();
    for (let i = 0; i < 40 && (state?.meals || []).some(m => m.description === 'ui delete probe'); i++)
      await new Promise(r => setTimeout(r, 100));
    await new Promise(r => setTimeout(r, 300));
    return { found: true, stateOk: !!state && Array.isArray(state.meals),
             gone: !(state?.meals || []).some(m => m.description === 'ui delete probe') };
  })()`);
  check('UI delete keeps state and removes the meal',
        del.found && del.stateOk && del.gone, JSON.stringify(del));
  check('UI delete produced no JS error', jsErrors.length === errsDel,
        jsErrors.slice(errsDel).join(' | ').slice(0, 300));

  // Regression (audit M12): a guarded button runs its handler once per tap burst.
  const guard = await evalJson(`(async () => {
    const b = document.createElement('button'); b.id = 'guard-probe';
    document.body.appendChild(b); let n = 0;
    guardClick('guard-probe', async () => { n++; await new Promise(r => setTimeout(r, 200)); });
    b.click(); b.click(); b.click();
    const disabledMid = b.disabled;
    await new Promise(r => setTimeout(r, 350));
    const res = { n, disabledMid, enabledAfter: !b.disabled };
    b.remove(); return res;
  })()`);
  check('double tap runs a guarded save once and re-enables the button',
        guard.n === 1 && guard.disabledMid && guard.enabledAfter, JSON.stringify(guard));

  // Screenshot for the record.
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const out = join(process.env.ML_SHOT_DIR || '.', 'settings-auto-button.png');
  writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log(`  screenshot -> ${out}`);

  console.log(jsErrors.length ? `\n${jsErrors.length} JS error(s) total:\n` + jsErrors.join('\n') : '\nNo JS errors across full sequence.');
} finally {
  chrome.kill();
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
}
process.exit(failures ? 1 : 0);
