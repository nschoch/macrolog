/* MacroLog client. No build step, no dependencies. */
'use strict';

const $ = (id) => document.getElementById(id);

// Click handler that cannot run twice at once: a double tap on Save used to
// log the meal twice (and the duplicate lost its photo).
function guardClick(id, fn) {
  const btn = $(id);
  if (!btn) return;
  btn.addEventListener('click', async (ev) => {
    if (btn.dataset.busy) return;
    btn.dataset.busy = '1';
    btn.disabled = true;
    try { await fn(ev); } finally {
      delete btn.dataset.busy;
      btn.disabled = false;
    }
  });
}
const CIRC = 2 * Math.PI * 86;
let state = null;
let pendingPhoto = null;   // { temp_photo, dataUrl }
// Server-side image references for the meal currently under review (temp upload
// paths or saved-meal basenames), so "Rescan" can re-run the model unchanged.
let reviewPhotos = [];
// The model's PRE-calibration estimate payload for the meal under review
// (the estimate response's `raw`, stored verbatim). Sent back on save so the
// server can persist it as the calibrator's measurement baseline -- without
// it, a correction would be measured against the calibrated numbers instead
// of the model's own prediction, and the learner would cancel itself out.
let reviewRaw = null;
// Provenance of the estimate under review, sent back on save so the meal
// records which provider/model produced it (the server validates provider
// against the registry; an empty/unknown value means "hand-typed" and opts
// out of correction training).
let reviewProvider = '';
let reviewModel = '';
let reviewConfidence = null;
// Which day the Today view is showing. '' = today (server default).
// All writes (meals, weights) stamp this date while browsing a past day.
let viewDate = '';   // '' = today, else YYYY-MM-DD being browsed

// --------------------------------------------------------------- units layer
// Canonical storage is metric (kg / cm). Imperial is a pure display + input
// conversion at the edges, so toggling never rewrites history or the DB.
const LB_PER_KG = 2.2046226;
const CM_PER_IN = 2.54;

const U = {
  get imperial() { return state?.settings?.units === 'imperial'; },
  kgToLb(kg) { return kg * LB_PER_KG; },
  lbToKg(lb) { return lb / LB_PER_KG; },
  // Weight as a formatted string in the active unit ("176.4 lb" / "80.0 kg").
  weight(kg, withUnit = true) {
    if (kg == null || isNaN(kg)) return '–';
    const v = this.imperial ? this.kgToLb(kg) : kg;
    return v.toFixed(1) + (withUnit ? (this.imperial ? ' lb' : ' kg') : '');
  },
  // Compact weight for stat cards and the daily prefill. Always keep one
  // decimal: rounding to a whole pound also truncated the prefilled value when
  // the user tapped Log without retyping it, silently losing the tenth.
  weightShort(kg) {
    return this.weight(kg, false);
  },
  // Rate of change per week, converted from kg/wk.
  rate(kgPerWk, withUnit = true) {
    if (kgPerWk == null || isNaN(kgPerWk)) return '–';
    const sign = kgPerWk > 0 ? '+' : '';
    const v = this.imperial ? this.kgToLb(kgPerWk) : kgPerWk;
    return sign + v.toFixed(this.imperial ? 1 : 2) +
      (withUnit ? (this.imperial ? ' lb/wk' : ' kg/wk') : '');
  },
  // Protein target ratio: canonical storage is g/kg of body weight. Imperial
  // profiles read g/lb, so convert only at the display/input edge. This is a
  // ratio, not a mass: 1 g/kg = 1/2.2046 g/lb.
  proteinToDisplay(gPerKg) {
    if (gPerKg == null || isNaN(gPerKg)) return '';
    return this.imperial ? gPerKg / LB_PER_KG : gPerKg;
  },
  proteinFromDisplay(value) {
    const v = Number(value);
    return this.imperial ? v * LB_PER_KG : v;
  },
  // Height: metric shows "178 cm"; imperial shows feet+inches like 5'10".
  height(cm) {
    if (cm == null || isNaN(cm)) return '';
    if (!this.imperial) return Math.round(cm) + ' cm';
    const totalIn = cm / CM_PER_IN;
    let ft = Math.floor(totalIn / 12), inch = Math.round(totalIn % 12);
    if (inch === 12) { ft += 1; inch = 0; }
    return `${ft}'${inch}"`;
  },
  // Parse a height entered in the active unit back to canonical cm.
  heightToCm(value, inches) {
    if (this.imperial) {
      const ft = Number(value) || 0;
      const ins = Number(inches) || 0;
      return (ft * 12 + ins) * CM_PER_IN;
    }
    return Number(value) || 0;
  },
  // Parse a weight entered in the active unit back to canonical kg.
  weightToKg(value) { return this.imperial ? this.lbToKg(Number(value)) : Number(value); },
  wUnitLabel() { return this.imperial ? 'lb' : 'kg'; },
};

// ------------------------------------------------------------------ helpers
// The browser's IANA zone. Sent on every request so the server interprets the
// wall-clock times we post (and "today") in the user's timezone rather than the
// server's. Recomputed per call so a device that changes zone self-corrects.
function clientTz() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; }
  catch (_) { return ''; }
}

let loginRedirectStarted = false;

async function api(path, opts = {}, timeoutMs) {
  // The server only accepts JSON bodies labelled as JSON (CSRF hardening).
  const json = typeof opts.body === 'string' ? { 'Content-Type': 'application/json' } : {};
  const res = await fetchWithTimeout('/api/' + path,
    { ...opts, headers: { ...json, ...(opts.headers || {}), 'X-Client-TZ': clientTz() } },
    timeoutMs);
  let data = {};
  try { data = await res.json(); } catch (_) { /* empty body */ }
  if (res.status === 401 && data.login) {
    // Session missing/expired: bounce to OIDC login, preserving current view.
    // Several API calls can 401 together on load; only start the login once,
    // or each redirect appends another in-flight state to the login cookie.
    if (!loginRedirectStarted) {
      loginRedirectStarted = true;
      window.location.assign(data.login + '?next=' + encodeURIComponent(location.pathname));
    }
    throw new Error('signing in…');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// Hard deadline for every API call: a wedged service worker (seen with
// headless Chrome + SW-controlled pages) can hang fetches forever; without a
// timeout the UI just sits on the spinner and never recovers.
async function fetchWithTimeout(url, opts = {}, ms = 25000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('Server not responding — check it is running, then retry.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, 3400);
}

function loading(on, text = 'Analyzing photo…') {
  $('loading-text').textContent = text;
  $('loading').hidden = !on;
}

const fmt = (n) => Math.round(Number(n) || 0).toLocaleString();

// --------------------------------------------------------------------- tabs
$('tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-view]');
  if (!btn) return;
  document.querySelectorAll('#tabs button').forEach(b => {
    const on = b === btn;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  $('view-' + btn.dataset.view).classList.add('active');
  if (btn.dataset.view === 'trend') loadTrend();
  if (btn.dataset.view === 'settings') renderSettings();
});

// --------------------------------------------------------------- today view
function renderUserChip(s) {
  const chip = $('user-chip');
  if (!chip) return;
  if (s.auth_enabled && s.user) {
    chip.hidden = false;
    chip.textContent = (s.user.name || s.user.email || 'account').split(' ')[0].slice(0, 12);
    chip.title = `${s.user.email || s.user.name} · tap to sign out`;
  } else {
    chip.hidden = true;
  }
}

const DAY_FMT = { weekday: 'short', month: 'short', day: 'numeric' };
function isoShift(iso, days) {
  const d = new Date(iso + 'T12:00:00');   // noon avoids DST edge shifts
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function renderDayHeader(day) {
  const el = $('day-title');
  if (!el) return;
  const d = new Date(day + 'T12:00:00');
  const label = d.toLocaleDateString(undefined, DAY_FMT);
  el.textContent = !viewDate ? 'Today' : day === todayISO() ? 'Today' : label;
  $('btn-day-next').disabled = isoShift(day, 1) > todayISO();
  const pick = $('day-pick');
  pick.value = day; pick.max = todayISO();
  // Keep the (hidden) input parked under the title so when Safari anchors its
  // native picker to the input's rect, it appears there — not bottom-left.
  const r = el.getBoundingClientRect();
  pick.style.top = Math.round(r.top + window.scrollY - 6) + 'px';
}

$('btn-day-prev').addEventListener('click', () => {
  const d = isoShift(state?.date || todayISO(), -1);
  viewDate = d === todayISO() ? '' : d;
  refresh();
});
$('btn-day-next').addEventListener('click', () => {
  const d = isoShift(state?.date || todayISO(), 1);
  if (d >= todayISO()) { viewDate = ''; refresh(); return; }
  viewDate = d; refresh();
});
// Tapping the date title opens the native picker. showPicker() (Chrome 99+,
// Safari 16+) anchors at the input's rect, which we park under the title.
// Fallback for older Safari: unhide briefly and focus — iOS still needs a tap
// inside the input itself to raise the wheel, so the title doubles as a hint.
$('day-title').addEventListener('click', () => {
  const pick = $('day-pick');
  const r = $('day-title').getBoundingClientRect();
  pick.style.top = Math.round(r.top + window.scrollY - 6) + 'px';
  if (typeof pick.showPicker === 'function') {
    try { pick.showPicker(); return; } catch (_) { /* outside a gesture or unsupported */ }
  }
  pick.style.opacity = '0.999'; pick.style.pointerEvents = 'auto';
  pick.focus();
  setTimeout(() => { pick.style.opacity = ''; pick.style.pointerEvents = ''; }, 400);
});
// The date input itself is an invisible overlay (not a tab stop); the title
// is the visible keyboard path to the same native picker.
$('day-title').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  $('day-title').click();
});
$('day-pick').addEventListener('change', (e) => {
  const d = e.target.value;
  if (!d) return;
  viewDate = d === todayISO() ? '' : d;
  refresh();
});

// Consumed vs remaining is a display preference, so it lives on the device
// rather than in the per-user settings blob.
function macroMode() {
  try { return localStorage.getItem('ml_macro_mode') === 'consumed' ? 'consumed' : 'remaining'; }
  catch (_) { return 'remaining'; }
}

function renderMacroMode() {
  const host = $('macro-mode');
  if (!host) return;
  const mode = macroMode();
  host.querySelectorAll('button[data-mode]').forEach(b => {
    const on = b.dataset.mode === mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

$('macro-mode').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  try { localStorage.setItem('ml_macro_mode', b.dataset.mode); } catch (_) { /* private mode */ }
  if (state) renderToday(state);
});

function renderToday(s) {
  renderUserChip(s);
  renderDayHeader(s.date);
  renderMacroMode();
  const c = s.consumed, t = s.targets;
  const exercise = s.exercise || 0;
  const remaining = t.calories - c.calories + exercise;
  const left = macroMode() === 'remaining';

  $('kcal-left').textContent = fmt(left ? Math.abs(remaining) : c.calories);
  $('ring-label').textContent = left
    ? (remaining >= 0 ? 'kcal left' : 'kcal over')
    : 'kcal eaten';

  const frac = Math.max(0, Math.min(1, (c.calories - exercise) / (t.calories || 1)));
  const ring = $('ring-cal');
  ring.style.strokeDashoffset = CIRC * (1 - frac);
  ring.style.stroke = remaining < -50 ? 'var(--danger)'
    : remaining < 250 ? 'var(--carbs)' : 'var(--accent)';

  const macros = [
    ['protein', 'Protein', c.protein, t.protein, 'var(--protein)'],
    ['carbs', 'Carbs', c.carbs, t.carbs, 'var(--carbs)'],
    ['fat', 'Fat', c.fat, t.fat, 'var(--fat)'],
  ];
  const fiberGot = c.fiber || 0, fiberWant = t.fiber || 0;
  $('macro-row').innerHTML = macros.map(([key, label, got, want, color]) => {
    // Remaining mode must show an overage (as "N g over"), not clamp it to 0.
    const diff = want - got;
    const over = left && diff < 0;
    const shown = left ? Math.abs(diff) : got;
    // Fiber rides along with carbs as a subset, so it is a quiet sub-line there
    // rather than a fourth bar implying another thing to hit.
    const sub = key === 'carbs'
      ? `<div class="macro-sub"><span>fiber</span><b>${fmt(fiberGot)} / ${fmt(fiberWant)}g</b></div>`
      : '';
    return `
    <div class="macro">
      <div class="macro-name">${label}</div>
      <div class="macro-val">${fmt(shown)}<span>${over ? 'g over' : `of ${fmt(want)}g`}</span></div>
      <div class="bar"><i style="width:${Math.min(100, want ? got / want * 100 : 0)}%;background:${color}"></i></div>${sub}
    </div>`;
  }).join('');

  renderStatus(s);
  renderGroups(s.groups, s.meals);
}

function renderStatus(s) {
  const bits = [];
  const ready = (s.providers || []).filter(p => p.configured && p.kind !== 'stub');
  if (!ready.length) {
    bits.push(['warn', 'No AI provider configured — estimates use the offline placeholder. Set one up in Settings.']);
  }
  const tr = s.trend || {};
  if (tr.reliable && tr.slope_kg_per_week != null) {
    const rate = tr.slope_kg_per_week;
    bits.push(['ok', `Weight trend: <b>${U.rate(rate)}</b> · smoothed <b>${U.weight(tr.current_kg)}</b>`]);
  } else if (!tr.reliable) {
    // Countdown from the real adaptive gates (8 weigh-ins, 14 days, 10 logged
    // intake days), not the old "4 more weigh-ins" guess.
    const adaptive = (s.target_detail || {}).adaptive || {};
    const points = tr.points != null ? tr.points : (s.weights_count || 0);
    const days = tr.days_covered != null ? tr.days_covered : 0;
    const logged = adaptive.logged_days || 0;
    const need = [];
    if (points < 8) need.push(`${8 - points} more weigh-in${8 - points === 1 ? '' : 's'}`);
    if (days < 14) need.push(`${14 - days} more day${14 - days === 1 ? '' : 's'} of weight data`);
    if (logged < 10) need.push(`${10 - logged} more logged-intake day${10 - logged === 1 ? '' : 's'}`);
    if (need.length) {
      bits.push(['', `Target adapts after 8 weigh-ins over 14 days and 10 logged-intake days — still needs ${need.join(', ')}.`]);
    } else {
      bits.push(['', 'Target holding — needs 14 days / 8 weigh-ins of trend data.']);
    }
  }
  if (s.needs_setup) bits.push(['warn', 'Tell us your height and goal in Settings to seed your calorie target.']);
  if (s.exercise) bits.push(['', `<b>+${fmt(s.exercise)}</b> kcal credited from activity today`]);
  if (s.settings && s.settings.calorie_target_locked) {
    bits.push(['', 'Manual target — automatic adjustments paused.']);
  }

  $('status-strip').innerHTML = bits.map(([cls, html]) =>
    `<div class="pill ${cls}">${html}</div>`).join('');
}

function confColor(c) {
  return c >= 0.75 ? 'var(--accent)' : c >= 0.5 ? 'var(--carbs)' : 'var(--danger)';
}

// Record provenance badge. "no AI" = typed in the Manual form; "re-logged" =
// tapped from Frequently logged, which reuses a past item without a model call.
// Neither is the per-item auto/manual macro mode in the review editor.
function sourceBadge(m) {
  if (m.source === 'manual') {
    return ' · <span title="Not an AI estimate — typed by hand">no AI</span>';
  }
  if (m.source === 'relog') {
    return ' · <span title="Re-logged from Frequently logged — no model call">re-logged</span>';
  }
  return '';
}

function mealRowHtml(m) {
    const time = fmtTime(m.ts);
    // A meal may carry several photos (plate + nutrition label); show them all.
    const pics = (m.photos && m.photos.length ? m.photos : (m.photo ? [m.photo] : []));
    const thumb = pics.length
      ? pics.slice(0, 2).map(p => `<img class="meal-thumb" src="/api/photo/${encodeURIComponent(p)}" alt="" loading="lazy">`).join('')
      : `<div class="meal-thumb"></div>`;
    const comps = (m.items || []);
    // Expanded rows show the full macro split, not just grams and calories.
    // Abbreviated labels keep four numbers on one line on a phone; the title
    // on each abbreviation spells it out for touch/assistive use.
    const macro = (abbr, full, val) =>
      `<span class="c-macro"><abbr title="${full}">${abbr}</abbr> ${fmt(val)}g</span>`;
    const compHtml = comps.length ? `
      <ul class="comp-list">${comps.map(c =>
        `<li><span class="c-name">${esc(c.name || 'item')}${c.detail
          ? `<span class="c-detail">${esc(c.detail)}</span>` : ''}</span><span class="c-g">${fmt(c.grams)}g</span><span class="c-k">${fmt(c.calories)}</span>
          <span class="c-macros" aria-label="Protein ${fmt(c.protein)} grams, carbs ${fmt(c.carbs)} grams, fiber ${fmt(c.fiber)} grams, fat ${fmt(c.fat)} grams">${macro('P', 'Protein', c.protein)}${macro('C', 'Carbs', c.carbs)}${macro('Fib', 'Fiber', c.fiber)}${macro('F', 'Fat', c.fat)}</span></li>`
      ).join('')}</ul>` : '';
  return `<li class="meal ${comps.length ? 'has-comps' : ''}" data-id="${m.id}">
      <div class="meal-row" data-toggle="${m.id}" tabindex="0"${viewDate ? '' : ' aria-expanded="false"'}>
        ${thumb}
        <div class="meal-info">
          <div class="meal-desc">${esc(m.description || 'Food')}</div>
          <div class="meal-meta"><span class="conf-dot" style="background:${confColor(m.confidence)}"></span>${time}${sourceBadge(m)}${comps.length ? ` · ${comps.length} item${comps.length === 1 ? '' : 's'}` : ''}</div>
        </div>
        <div class="meal-kcal">${fmt(m.calories)}<small>kcal</small></div>
        <div class="meal-actions">
          <button class="icon-btn" data-act="edit" aria-label="Edit food">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20h4L20 8l-4-4L4 16v4z"/></svg>
          </button>
          <button class="icon-btn" data-act="del" aria-label="Delete food">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 7h14M9 7V5h6v2M7 7l1 13h8l1-13"/></svg>
          </button>
        </div>
      </div>
      ${compHtml}
    </li>`;
}

// Grouped day view: server clusters records into eatings by time proximity, so
// logging a second dish does not create a competing "meal" and the label comes
// from when you ate rather than a dropdown you have to answer every time.
// Clock-time rendering honours the per-user preference. Epochs are the storage
// format, so switching format never rewrites data -- it is display only.
function is24h() {
  return (state?.settings?.time_format || '12h') === '24h';
}

function fmtTime(ts) {
  const d = new Date(ts * 1000);
  if (is24h()) {
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// The group spine shows the hour food was started, not a meal category and not
// the minute. Exact times stay on each food row.
function fmtHour(ts) {
  const d = new Date(ts * 1000);
  if (is24h()) return String(d.getHours()).padStart(2, '0') + ':00';
  const h = d.getHours();
  return `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
}

// Normally the hour is enough. When two clusters start in the same hour, the
// repeated "12 PM" would be ambiguous, so those headers fall back to the exact
// start time.
function groupLabel(g) {
  const hourOf = (ts) => new Date((+ts || 0) * 1000).getHours();
  const sameHour = (state?.groups || []).filter(x => hourOf(x.start_ts) === hourOf(g.start_ts));
  return sameHour.length > 1 ? fmtTime(g.start_ts) : fmtHour(g.start_ts);
}

function renderGroups(groups, meals) {
  const host = $('meal-groups');
  const byId = Object.fromEntries((meals || []).map(m => [m.id, m]));
  $('meals-empty').hidden = (meals || []).length > 0;
  if (!groups || !groups.length) { host.innerHTML = ''; return; }
  host.innerHTML = groups.map(g => {
    const rows = g.meal_ids.map(id => byId[id]).filter(Boolean).map(mealRowHtml).join('');
    // Each group is a time cluster; the heading is its start hour. Calling the
    // record count "items" collided with a food's components, so use "foods".
    const n = +g.count || 0;
    const label = groupLabel(g);
    return `<section class="meal-group" data-group="${g.id}">
      <header class="group-head">
        <h3>${esc(label)}</h3>
        <span class="group-kcal">${fmt(g.calories)}<small>kcal</small></span>
        <span class="group-meta">${n} food${n === 1 ? '' : 's'}</span>
        <span class="group-acts">
          <button class="ghost tiny group-add" data-add-food="${g.id}"
            title="Add another food to ${esc(label)}"><svg class="icon" aria-hidden="true" focusable="false"><use href="#i-plus"></use></svg>Add food</button>
          <button class="ghost tiny group-copy" data-copy-group="${g.id}"
            title="Copy these foods to another day"><svg class="icon" aria-hidden="true" focusable="false"><use href="#i-copy"></use></svg>Copy</button>
        </span>
      </header>
      <ul class="meal-list">${rows}</ul>
    </section>`;
  }).join('');
}

const esc = (s) => String(s || '').replace(/[&<>"']/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const cap = (s) => s ? s[0].toUpperCase() + s.slice(1) : '';
const iconSvg = (name) =>
  `<svg class="icon" aria-hidden="true" focusable="false"><use href="#i-${name}"></use></svg>`;

// ------------------------------------------------------------- meal actions
// "+ Add food" on a group header: compose the next food directly into that
// time cluster. Copy opens a small sheet that duplicates the whole cluster on
// another day.
$('meal-groups').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-add-food]');
  if (!btn) return;
  const g = findGroup(btn.dataset.addFood);
  if (!g) return;
  openAddSheet(scopeForGroup(g));
});

$('meal-groups').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy-group]');
  if (!btn) return;
  const g = findGroup(btn.dataset.copyGroup);
  if (!g) return;
  openCopyGroupSheet(g);
});

$('meal-groups').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const li = btn.closest('.meal');
  const id = Number(li.dataset.id);
  const meal = (state?.meals || []).find(m => m.id === id);
  if (!meal) return;

  if (btn.dataset.act === 'del') {
    if (!confirm(`Delete "${meal.description || 'this food'}"?`)) return;
    try {
      // refresh() reassigns `state` itself; assigning its (undefined) return
      // value here used to blank state and break Edit/Delete/Settings.
      await api(`meals/${id}`, { method: 'DELETE' });
      await refresh();
      toast('Food deleted');
    } catch (err) { toast(err.message, true); }
    return;
  }

  if (btn.dataset.act === 'edit') {
    openReview({
      estimate: {
        description: meal.description, calories: meal.calories,
        protein: meal.protein, carbs: meal.carbs, fat: meal.fat, fiber: meal.fiber,
        items: meal.items || [], ts: meal.ts, date: meal.date,
      },
      provider: meal.provider, model: meal.model, editingId: id,
      // Keep the saved provenance when editing: without it, openReview assumed
      // photo/text and a hand-entered food silently lost its "no AI" marker.
      source: meal.source,
      // Carry the saved photo list through this path too; otherwise opening a
      // today meal via the pencil hides the Rescan button even though it has
      // an image. (Past-day taps pass the whole meal and already work.)
      photos: (meal.photos && meal.photos.length) ? meal.photos
        : (meal.photo ? [meal.photo] : []),
      photoUrl: meal.photo ? `/api/photo/${encodeURIComponent(meal.photo)}` : null,
    });
  }
});

// Tap a meal row (not its action buttons): on today, expand/collapse the
// breakdown; on a past day, open it for editing — that's how you fix an old log.
async function activateMealRow(head) {
  if (!viewDate) {
    const open = head.parentElement.classList.toggle('open');
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    return;
  }
  try {
    const m = await api(`meals/${head.dataset.toggle}`);
    openReview({ estimate: m, provider: m.provider, model: m.model,
      editingId: m.id, source: m.source,
      photoUrl: m.photo ? `/api/photo/${encodeURIComponent(m.photo)}` : null });
  } catch (err) { toast(err.message, true); }
}

$('meal-groups').addEventListener('click', async (e) => {
  if (e.target.closest('[data-act]')) return;
  const head = e.target.closest('.meal-row'); if (!head) return;
  await activateMealRow(head);
});

// Keyboard users get the same expand/edit action as a tap.
$('meal-groups').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  if (e.target.closest('button, a, input, select, textarea')) return;
  const head = e.target.closest('.meal-row'); if (!head) return;
  e.preventDefault();
  activateMealRow(head);
});

// ------------------------------------------------------------ review sheet
let compItems = [];        // live editable components for the open meal
// When the Add sheet is opened from a group on Today ("+ Add food"), this holds
// the target group so the new food is saved into it instead of becoming a
// separate entry. Null means a normal, unscoped Add.
let addTarget = null;
// The same target while the review sheet is open. Kept separately so closing
// one sheet does not silently retarget the other.
let reviewScope = null;

function hmOfTs(ts) {
  const d = new Date((+ts || 0) * 1000);
  return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}

// A time cluster on Today, expressed as the date/time a new food must carry to
// join it. Using the cluster's start keeps the derived gap grouping intact
// without storing a group id anywhere.
function scopeForGroup(g) {
  return {
    groupId: g.id,
    label: groupLabel(g),
    start_ts: g.start_ts,
    date: state?.date || todayISO(),
    time: hmOfTs(g.start_ts),
  };
}

function findGroup(groupId) {
  return (state?.groups || []).find(g => String(g.id) === String(groupId)) || null;
}

function findGroupForMeal(mealId) {
  return (state?.groups || []).find(g =>
    (g.meal_ids || []).some(id => String(id) === String(mealId))) || null;
}

// ------------------------------------------------------- copy group to day
let copySourceGroup = null;
// The day being viewed when the sheet opened. Kept here so the quick-target
// pills can disable "the day you're on" even if state is refreshed under us.
let copySourceDate = '';

function isoOf(d) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function fmtDay(iso) {
  return new Date(iso + 'T12:00:00')
    .toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

// Today and tomorrow together, so the two quick targets can never disagree
// across a midnight rollover.
function quickCopyDates() {
  const t = new Date();
  const today = isoOf(t);
  t.setDate(t.getDate() + 1);
  return { today, tomorrow: isoOf(t) };
}

// Copying yesterday's breakfast to today is the common case; copying today's
// food somewhere should default forward, never onto itself.
function defaultCopyDate(sourceDate) {
  const today = todayISO();
  if (sourceDate && sourceDate < today) return today;
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return isoOf(d);
}

// Reflect the chosen target date back into the Today/Tomorrow pills. Without
// this they never showed a selected state, so a tap looked like a dead control
// — the date field above them was the only feedback. A pill naming the day
// already on screen is disabled, because copying a day onto itself is refused.
function syncCopyQuick() {
  const val = $('copy-date').value;
  const source = copySourceDate || state?.date || todayISO();
  const { today, tomorrow } = quickCopyDates();
  $('copy-quick').querySelectorAll('[data-copy-day]').forEach((b) => {
    const day = b.dataset.copyDay === 'today' ? today : tomorrow;
    const on = val === day;
    const isSource = day === source;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.disabled = isSource;
    b.title = isSource ? 'That is the day you are viewing' : '';
  });
}

function openCopyGroupSheet(g) {
  copySourceGroup = g;
  const source = state?.date || todayISO();
  copySourceDate = source;
  const n = +g.count || (g.meal_ids || []).length;
  $('copy-group-hint').textContent =
    `Copy ${n} food${n === 1 ? '' : 's'} from ${fmtDay(source)} to another day. ` +
    'Photos and components come along.';
  $('copy-date').value = defaultCopyDate(source);
  syncCopyQuick();
  $('copy-group-sheet').hidden = false;
  document.body.style.overflow = 'hidden';
}

$('btn-cancel-copy').addEventListener('click', closeSheets);
$('copy-group-sheet').addEventListener('click', (e) => {
  backdropTapCloses(e, 'copy-group-sheet', closeSheets);
});
// Typing or picking a date by hand must move the highlight too.
$('copy-date').addEventListener('input', syncCopyQuick);
$('copy-date').addEventListener('change', syncCopyQuick);
$('copy-quick').addEventListener('click', (e) => {
  const b = e.target.closest('[data-copy-day]');
  if (!b || b.disabled) return;
  // Recompute at click time: the sheet may have been open across midnight.
  const q = quickCopyDates();
  $('copy-date').value = b.dataset.copyDay === 'tomorrow' ? q.tomorrow : q.today;
  syncCopyQuick();
});

guardClick('btn-do-copy', async () => {
  const g = copySourceGroup;
  if (!g) return;
  const target = $('copy-date').value;
  const source = copySourceDate || state?.date || todayISO();
  if (!target) { toast('Choose a day to copy to', true); return; }
  if (target === source) { toast('Choose a different day', true); return; }
  try {
    const res = await api('meals/copy-group', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meal_ids: g.meal_ids, date: target }),
    });
    closeSheets();
    toast(`Copied ${res.copied} food${res.copied === 1 ? '' : 's'} to ${fmtDay(target)}`);
  } catch (err) { toast(err.message, true); }
});

function nowHM() { const d = new Date(); return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`; }
function todayISO() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }

// Recompute a component's macros from grams, preserving per-gram density.
// ---------------------------------------------------------- auto vs manual
// Default is AUTO: grams is the single input and kcal/P/C/F are derived from the
// item's per-gram density, so any portion change always updates the macros.
// MANUAL hands the macro fields to the user, for cases where the numbers come
// from a printed label and must not be scaled by an estimated weight.
//
// Density is anchored once (_unit = macros per gram) rather than recomputed from
// rounded values on every keystroke -- otherwise repeated edits drift.
function densityOf(it) {
  if (!(+it.grams > 0)) return null;
  const g = +it.grams;
  return { calories: (+it.calories || 0) / g, protein: (+it.protein || 0) / g,
           carbs: (+it.carbs || 0) / g, fat: (+it.fat || 0) / g,
           fiber: (+it.fiber || 0) / g };
}

function ensureDensity(it) {
  if (it._unit) return it._unit;
  const d = densityOf(it);
  if (d) it._unit = d;
  return it._unit || null;
}

function isManual(it) { return it._manual === true; }

function applyDensity(it, grams) {
  it.grams = grams;
  const u = it._unit;
  if (!u || !(grams >= 0)) return it;
  it.calories = +(u.calories * grams).toFixed(1);
  it.protein = +(u.protein * grams).toFixed(1);
  it.carbs = +(u.carbs * grams).toFixed(1);
  it.fat = +(u.fat * grams).toFixed(1);
  it.fiber = +((u.fiber || 0) * grams).toFixed(1);
  return it;
}

// Portion change. Auto rows recompute macros from density; manual rows only
// record the weight (the user owns those numbers).
function rescaleItem(it, newGrams) {
  if (isManual(it)) { it.grams = newGrams; return it; }
  if (!(+it.grams > 0)) {
    // No baseline weight: nothing to derive from (e.g. a model that returned
    // macros but no grams). Record the weight; the hint explains the rest.
    it.grams = newGrams;
    return it;
  }
  applyDensity(it, newGrams);
  return it;
}

function sumComps() {
  return compItems.reduce((a, i) => ({
    calories: a.calories + (+i.calories || 0), protein: a.protein + (+i.protein || 0),
    carbs: a.carbs + (+i.carbs || 0), fat: a.fat + (+i.fat || 0),
    fiber: a.fiber + (+i.fiber || 0),
  }), { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 });
}

function refreshTotals() {
  const hasComps = compItems.length > 0;
  const t = sumComps();
  // With no components the manual total fields ARE the meal, so the summary
  // must follow them (the save path reads the same fields).
  const shown = hasComps ? t : {
    calories: Number($('r-cal').value) || 0,
    protein: Number($('r-pro').value) || 0,
    carbs: Number($('r-car').value) || 0,
    fat: Number($('r-fat').value) || 0,
    fiber: Number($('r-fib') ? $('r-fib').value : 0) || 0,
  };
  $('r-total-shown').textContent = `${fmt(shown.calories)} kcal · P${Math.round(shown.protein)} `
    + `C${Math.round(shown.carbs)} F${Math.round(shown.fat)}`
    + (shown.fiber ? ` · fiber ${Math.round(shown.fiber)}` : '');
  // When components exist they are the source of truth; reflect them into the
  // (collapsible) total fields so either view is consistent. Those fields are
  // read-only then, because editing them would silently be overwritten.
  if (hasComps) {
    $('r-cal').value = Math.round(t.calories); $('r-pro').value = Math.round(t.protein);
    $('r-car').value = Math.round(t.carbs); $('r-fat').value = Math.round(t.fat);
    if ($('r-fib')) $('r-fib').value = +(t.fiber || 0).toFixed(1);
  }
  ['r-cal', 'r-pro', 'r-car', 'r-fat', 'r-fib'].forEach((id) => {
    const el = $(id);
    if (el) el.readOnly = hasComps;
  });
  // Calorie/macro sanity check (derived, changes nothing). This app treats
  // fiber as a subset of carbs (see the "Fiber of carbs" field and the clamp
  // that keeps fiber <= carbs), so the macros on screen imply a calorie floor
  // of 4*carbs + 4*protein + 9*fat, carbs counted GROSS. That convention is not
  // an assumption: the psyllium label states 35 kcal on 8g carb and 0 fat/protein,
  // i.e. exactly 4 kcal per gram of TOTAL carbohydrate with the 7g of fiber inside
  // it, which is the same rule that makes oats come out right (150 logged against
  // 155 implied).
  //
  // Real case: psyllium husks logged as 10 kcal with 8.6g carbs and 8.6g fiber.
  // The label says 35 per 10g serving. 10 matches neither gross (34) nor
  // net-of-fiber (0) -- the estimate set fiber equal to total carbohydrate and
  // then priced the remainder at roughly nothing.
  //
  // Thresholds were tuned against the existing 530 logged items rather than
  // picked: floor>=30, under 60% of the floor, at least 20 kcal short flags
  // exactly the 19 psyllium rows and no other food in the log. The floor keeps
  // genuinely zero-calorie fiber quiet -- sunfiber is legitimately 0 kcal per
  // gram and must never nag; at floor 25 it started to. The absolute deficit
  // keeps small roundings quiet. Phrased as a question because only the user
  // has the bag.
  const kcalFloor = 4 * t.carbs + 4 * t.protein + 9 * t.fat;
  const check = $('r-kcal-check');
  if (check) {
    const worthFlagging = hasComps && kcalFloor >= 30
      && t.calories < kcalFloor * 0.6 && kcalFloor - t.calories >= 20;
    check.hidden = !worthFlagging;
    if (worthFlagging) {
      check.textContent = 'These macros imply at least ~' + Math.round(kcalFloor)
        + ' kcal, but ' + fmt(t.calories) + ' is entered'
        + ' \u2014 check the fiber/carb split or the portion against the label.';
    }
  }
  $('r-nocomp-hint').hidden = hasComps;
  // Manual totals are the only editable path when there is no breakdown, so
  // the totals block must stay visible in both states.
  $('r-totals-wrap').style.display = 'block';

  // Explain the asterisk on the g label: with no starting weight there is no
  // per-gram density to scale by. Evaluated last so it tracks the typed value.
  const hint = $('r-scale-hint');
  if (hint) {
    // Show it for ANY row without a weight, regardless of mode: with grams=0
    // there is no density, so scaling cannot work until one is supplied.
    const needsHint = compItems.some(i => !(+i.grams > 0));
    hint.hidden = !needsHint || !hasComps;
    if (!hint.hidden) hint.textContent = '* no portion weight yet \u2014 enter grams to scale automatically, or edit the macros directly.';
  }
  syncDescGrams();
}

// Typing a manual total must update the summary (and the save path reads the
// same inputs). Component totals are read-only, so these events only fire in
// the no-component state.
['r-cal', 'r-pro', 'r-car', 'r-fat', 'r-fib'].forEach((id) => {
  const el = $(id);
  if (el) el.addEventListener('input', refreshTotals);
});

// The description is a label, not a portion input, so typing "10g of nuts" there
// cannot rescale macros on its own. Rather than silently ignoring it, offer a
// one-tap apply whenever a single item's weight disagrees with the text.
function descGrams() {
  const t = $('r-desc') ? $('r-desc').value : '';
  const m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:g|grams?)\b/i);
  return m ? parseFloat(m[1].replace(',', '.')) : null;
}

function syncDescGrams() {
  const btn = $('btn-apply-desc-grams');
  if (!btn) return;
  const want = descGrams();
  if (want == null || !(want > 0) || compItems.length !== 1) { btn.hidden = true; return; }
  const cur = +compItems[0].grams || 0;
  if (Math.abs(want - cur) < 0.05) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.dataset.grams = String(want);
  btn.textContent = `Use ${want} g from description`;
}

$('r-desc').addEventListener('input', syncDescGrams);
$('btn-apply-desc-grams').addEventListener('click', () => {
  const want = Number($('btn-apply-desc-grams').dataset.grams);
  if (!(want > 0) || compItems.length !== 1) return;
  const it = compItems[0];
  if (!isManual(it) && !it._unit) { const d = densityOf(it); if (d) it._unit = d; }
  rescaleItem(it, want);
  renderCompEditor();
  toast(`Portion set to ${want} g`);
});

// Write an item's recomputed macros into its EXISTING row inputs. The focused
// element is skipped deliberately: assigning .value to the field being typed in
// resets the caret even without a full re-render (and drops the iOS keyboard).
function syncRowFromItem(row, it) {
  for (const inp of row.querySelectorAll('input[data-f]')) {
    const f = inp.dataset.f;
    if (f === 'grams' || f === 'name') continue;   // never touch what's typed
    if (inp === document.activeElement) continue;
    const shown = (f === 'protein' || f === 'fat' || f === 'carbs' || f === 'fiber')
      ? String(+(+it[f]).toFixed(1)) : String(Math.round(+it[f] || 0));
    if (inp.value !== shown) inp.value = shown;
  }
}

function renderCompEditor() {
  const wrap = $('r-items');
  if (!compItems.length) { wrap.innerHTML = ''; refreshTotals(); return; }
  wrap.innerHTML = compItems.map((it, idx) => {
    const manual = isManual(it);
    const ro = manual ? '' : 'readonly';
    const weightKnown = +it.grams > 0;
    // Labels are spelled out (P g / F g were unreadable) and the unit lives
    // INSIDE the field so "6" reads as "6 g" without an extra column.
    const field = (label, key, unit, opts = '') => `
      <label class="ir-cell"><span class="ir-lab">${label}</span>
        <span class="num"><input type="number" inputmode="numeric"
          value="${opts.raw ? opts.raw : (+it[key] || 0)}" data-f="${key}" ${opts.ro || ''}><i>${unit}</i></span>
      </label>`;
    return `
    <div class="item-row" data-i="${idx}">
      <div class="ir-top">
        <label class="ir-desc">
          <span class="ir-lab">General description</span>
          <input class="ir-name" value="${esc(it.name)}"
            placeholder="e.g. Greek yogurt" data-f="name">
        </label>
        <button class="ir-mode ${manual ? 'on' : ''}" data-mode="${idx}"
          title="${manual ? 'Macros are yours to edit; grams does not rescale them'
                          : 'Macros are calculated from grams — tap to edit them yourself'}">
          ${manual ? 'manual' : 'auto'}</button>
        <button class="ir-del" title="Remove" data-del="${idx}" aria-label="Remove component">×</button>
      </div>
      <label class="ir-desc ir-desc-specific">
        <span class="ir-lab">Specific description</span>
        <input class="ir-detail" value="${esc(it.detail || '')}"
          placeholder="brand, fat level, notes" data-f="detail">
      </label>
      <div class="ir-fields">
        ${field(weightKnown || manual ? 'Grams' : 'Grams *', 'grams', 'g',
                 { raw: +it.grams || '' })}
        ${field('Calories', 'calories', 'kcal', { ro, raw: Math.round(it.calories) || '' })}
        ${field('Protein', 'protein', 'g', { ro, raw: (+it.protein).toFixed(1) })}
        ${field('Carbs', 'carbs', 'g', { ro, raw: (+it.carbs).toFixed(1) })}
        ${field('Fat', 'fat', 'g', { ro, raw: (+it.fat).toFixed(1) })}
        ${field('Fiber <em>of carbs</em>', 'fiber', 'g', { raw: (+(it.fiber || 0)).toFixed(1) })}
      </div>
    </div>`;
  }).join('');
  refreshTotals();
}

// Apply a learned bias multiplier to a whole estimate, exactly the way the
// server's apply_calibration does: every component's macros AND the totals
// scale, so the invariant meal.total == SUM(items) survives a save (the save
// path re-sums items into the totals, and the server deliberately does the
// same -- if only the totals were scaled, the calibrated number would be
// discarded the moment a meal has components). Fiber scales too: it is a
// subset of the scaled carbs, never added on top.
function calibrateEstimate(estimate, calibrated) {
  const m = calibrated && +calibrated.mult;
  if (!estimate || !m || Math.abs(m - 1) < 0.02) return estimate;
  const scale = (v) => {
    const x = +v || 0;
    return x > 0 ? +(x * m).toFixed(1) : v;
  };
  const out = { ...estimate };
  if (Array.isArray(out.items)) {
    out.items = out.items.map((it) => {
      const row = { ...it };
      for (const k of ['calories', 'protein', 'carbs', 'fat', 'fiber']) {
        if (k in row) row[k] = scale(row[k]);
      }
      if (row.fiber != null && row.carbs != null) {
        row.fiber = Math.min(+row.fiber || 0, +row.carbs || 0);
      }
      return row;
    });
  }
  for (const k of ['calories', 'protein', 'carbs', 'fat', 'fiber']) {
    if (k in out) out[k] = scale(out[k]);
  }
  if (out.fiber != null && out.carbs != null) {
    out.fiber = Math.min(+out.fiber || 0, +out.carbs || 0);
  }
  return out;
}

function openReview({ estimate: estimateIn, provider, model, calibrated, previewUrl, photoUrl,
                      editingId, warning, photos, source, crosscheck, addTo, raw }) {
  // Estimates arrive with the calibrator's multiplier in `calibrated`; apply
  // it to items AND totals here so every display value, the component editor,
  // and the saved payload are calibrated and mutually consistent. (The server
  // derives totals from the item sum, so calibrated totals alone would be
  // undone by the sum of the un-calibrated items.)
  const e = calibrateEstimate(estimateIn || {}, calibrated);
  // `_raw` is internal transport (the model's untouched payload); it is not
  // part of the estimate the user edits, and sending it back inside `items`
  // would just get stripped server-side anyway.
  if (e && e._raw) delete e._raw;
  reviewScope = addTo || null;
  // Stash the model's own pre-calibration payload (estimate responses only;
  // editing or re-logging a saved meal has none). saveReview sends it back.
  reviewRaw = (!editingId && raw && typeof raw === 'object') ? raw : null;
  // Keep the rescan's provenance on the review even when editing; PATCH never
  // sends it (the server keeps the row's original), but the sheet should show
  // which model produced the numbers on screen.
  reviewProvider = provider ? String(provider) : '';
  reviewModel = model ? String(model).slice(0, 60) : '';
  reviewConfidence = (!editingId && typeof e.confidence === 'number')
    ? e.confidence : null;
  $('review-sheet').dataset.editing = editingId || '';
  // photo = camera/label shot, text = AI from a description, manual = typed or
  // re-logged from history (no model call).
  $('review-sheet').dataset.source = source
    || (previewUrl || photoUrl ? 'photo' : 'text');
  const scopeEl = $('r-scope');
  if (scopeEl) {
    if (reviewScope) {
      scopeEl.textContent = `Adding to ${reviewScope.label}`;
      scopeEl.hidden = false;
    } else {
      scopeEl.textContent = '';
      scopeEl.hidden = true;
    }
  }
  $('r-desc').value = e.description || '';
  compItems = (e.items || []).map(i => {
    const copy = { ...i };
    // Anchor density from the estimate so later gram edits scale exactly rather
    // than compounding rounding. No weight -> cannot derive, so start that row in
    // manual mode (the macro fields are editable straight away).
    if (+copy.grams > 0) copy._unit = densityOf(copy);
    else copy._manual = true;
    return copy;
  });
  // Manual totals as fallback when there are no components.
  $('r-cal').value = Math.round(e.calories || 0);
  $('r-pro').value = Math.round(e.protein || 0);
  $('r-car').value = Math.round(e.carbs || 0);
  $('r-fat').value = Math.round(e.fat || 0);
  $('r-fib').value = +(e.fiber || 0).toFixed(1);

  // Date/time default to now, the meal's stored time when editing, or the
  // target group's time when adding another food to it.
  $('r-date').value = editingId && e.date ? e.date
    : (reviewScope ? reviewScope.date : (viewDate || todayISO()));
  $('r-time').value = editingId && e.ts ? hmOfTs(e.ts)
    : (reviewScope ? reviewScope.time : nowHM());

  // The primary action names what will happen. "Add to log" while editing was a
  // lie (it PATCHes) and hid which group a scoped add targets.
  const saveLabel = editingId ? 'Save changes'
    : (reviewScope ? `Add to ${reviewScope.label}` : 'Add to log');
  if ($('btn-save-review-label')) $('btn-save-review-label').textContent = saveLabel;

  const img = $('review-img');
  // Prefer an explicit list (a rescan result), then saved-meal photos, then the
  // temp uploads from this session.
  // `estimateIn`, never `estimate`: it is destructured to a renamed binding at
  // the top of this function, so a bare `estimate` here was an uncaught
  // ReferenceError that aborted the rest of openReview — the sheet never
  // became visible and the click that opened it fell through to the backdrop
  // handler behind it, which is why a Frequently-logged chip just closed the
  // Add sheet and dropped back to the day view. `estimateIn` carries a saved
  // meal's `photos` list on the edit path.
  reviewPhotos = (photos && photos.length) ? photos
    : (estimateIn && estimateIn.photos && estimateIn.photos.length) ? estimateIn.photos
    : (stagedForSave && stagedForSave.length) ? stagedForSave.slice()
    : (pendingPhoto ? [pendingPhoto] : []);
  if ($('btn-rescan')) $('btn-rescan').hidden = reviewPhotos.length === 0;
  if ($('btn-copy-meal')) $('btn-copy-meal').hidden = !editingId;

  // Cross-check: a discriminative model's view of whether this total fits the
  // photo. Shown only when it disagrees, so a clean estimate stays quiet.
  const xc = $('r-crosscheck');
  if (xc) {
    const cc = crosscheck || null;
    if (cc && cc.suspect) {
      const pct = cc.plausible == null ? null : Math.round(cc.plausible * 100);
      xc.textContent = cc.reason === 'no food visible'
        ? 'Second opinion: this photo may not show food — double-check it.'
        : `Second opinion: only ${pct}% likely this total fits the portion shown — check the numbers.`;
      xc.hidden = false;
    } else {
      xc.hidden = true; xc.textContent = '';
    }
  }

  const src = previewUrl || photoUrl;
  img.src = src || '';
  img.style.display = src ? 'block' : 'none';
  // "Choose different photo" only makes sense when a photo is involved — hide
  // it when editing an existing meal or for text-described meals (no image).
  const pa = document.querySelector('.photo-actions');
  if (pa) pa.style.display = (editingId || !src) ? 'none' : 'block';

  renderCompEditor();

  const conf = Math.round((e.confidence ?? 0.5) * 100);
  const warn = $('r-warn');
  if (warn) {
    warn.textContent = warning || '';
    warn.hidden = !warning;
  }

  const sourceKind = $('review-sheet').dataset.source;
  const provLabel = provider ? cap(provider)
    : sourceKind === 'manual' ? 'No AI estimate'
    : sourceKind === 'relog' ? 'Re-logged from your history'
    : 'Manual';
  $('r-prov').innerHTML = `${esc(provLabel)}${model ? ' · ' + esc(model) : ''} · confidence <b style="color:${confColor(e.confidence ?? .5)}">${conf}%</b>${calibrated ? ' · calibrated by your history' : ''}`;

  $('review-sheet').hidden = false;
  // A long component list from the last review must not leave the next one
  // opened halfway down. Harmless on first open (already 0).
  const scroll = $('review-scroll');
  if (scroll) scroll.scrollTop = 0;
  document.body.style.overflow = 'hidden';
  // The sheet may already have been visible (rescan), so the observer will not
  // fire; move focus in explicitly when it is outside the dialog.
  syncSheetA11y();
}

// Component editor event delegation (lives on the container, survives re-render).
$('r-items').addEventListener('input', (ev) => {
  const row = ev.target.closest('.item-row'); if (!row) return;
  const idx = +row.dataset.i, f = ev.target.dataset.f, raw = ev.target.value;
  const it = compItems[idx]; if (!it) return;
  if (f === 'name') { it.name = raw; return; }
  if (f === 'detail') { it.detail = raw; return; }
  const val = Number(raw) || 0;
  if (f === 'fiber') {
    // Fiber is editable even in auto mode: the estimator sometimes omits it and
    // meals logged before it existed store 0, but it never affects the calorie
    // budget. Clamp to carbs (the subset rule) and re-anchor per gram so later
    // portion changes keep the correction.
    const cap = +it.carbs || 0;
    const v = cap > 0 ? Math.min(val, cap) : val;
    if (val > cap && cap > 0) toast(`Fiber can't exceed carbs (${cap} g)`, true);
    it.fiber = v;
    if (+it.grams > 0) {
      it._unit = Object.assign({}, it._unit || densityOf(it) || {}, { fiber: v / (+it.grams) });
    }
    syncRowFromItem(row, it);
    refreshTotals();
    return;
  }
  if (f === 'grams') {
    rescaleItem(it, val);
    // Never re-render here: replacing innerHTML destroys the input being typed
    // into, resetting the caret and dismissing the iOS keyboard.
    syncRowFromItem(row, it);
    refreshTotals();
    return;
  }
  if (isManual(it)) {
    it[f] = val;
    if (f === 'carbs' && (+it.fiber || 0) > val) it.fiber = val;
    // Keep the fiber input in step when lowering carbs clamps it.
    if (f === 'carbs') syncRowFromItem(row, it);
    // A manual edit re-anchors density from what is on screen, so flipping back
    // to auto scales from the numbers the user just confirmed.
    if (+it.grams > 0) {
      const d = densityOf(it);
      if (d) it._unit = d;
    }
    refreshTotals();
  }
  // Auto rows keep their macro inputs readonly, so this branch is unreachable
  // there; nothing to do if an event still arrives.
});

$('r-items').addEventListener('click', (ev) => {
  const mode = ev.target.closest('[data-mode]');
  if (mode) {
    const it = compItems[+mode.dataset.mode]; if (!it) return;
    if (isManual(it)) {
      // manual -> auto: re-derive from the values on screen so nothing jumps.
      if (!(+it.grams > 0)) {
        toast('Give it a weight first, then macros can be calculated', true);
        return;
      }
      const d = densityOf(it);
      if (d) it._unit = d;
      it._manual = false;
      toast('Macros now follow grams');
    } else {
      it._manual = true;      // auto -> manual: keep current numbers as the base
      toast('Macros are yours to edit now');
    }
    renderCompEditor();
    return;
  }
  const del = ev.target.closest('[data-del]'); if (!del) return;
  compItems.splice(+del.dataset.del, 1); renderCompEditor();
});

// Re-scan the SAME image(s) with the configured model: useful after a poor read,
// a provider/model change, or once notes have been added that clarify the plate.
$('btn-rescan').addEventListener('click', async () => {
  if (!reviewPhotos.length) { toast('No photo to rescan', true); return; }
  const keep = { date: $('r-date').value, time: $('r-time').value,
                 editing: $('review-sheet').dataset.editing,
                 preview: $('review-img').src || null,
                 source: $('review-sheet').dataset.source,
                 scope: reviewScope };
  loading(true, 'Re-scanning photo…');
  try {
    const data = await api('rescan', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ photos: reviewPhotos, text: $('r-desc').value.trim() }),
    });
    if (data.warning) toast(data.warning, true);
    openReview(Object.assign({}, data, {
      photos: data.photos || reviewPhotos,
      editingId: keep.editing || undefined,
      previewUrl: keep.preview,
      addTo: keep.scope,
      source: keep.source || undefined,
    }));
    // openReview re-derives these; put back whatever the user had chosen.
    if (keep.date) $('r-date').value = keep.date;
    if (keep.time) $('r-time').value = keep.time;
    toast('Re-scanned — check the numbers');
  } catch (err) {
    toast(err.message, true);
  } finally {
    loading(false);
  }
});

// Duplicate the saved food (including a private copy of its photo) to today.
// The copy is created server-side, so the original row is never moved.
$('btn-copy-meal').addEventListener('click', async () => {
  const editing = Number($('review-sheet').dataset.editing);
  if (!editing) return;
  const btn = $('btn-copy-meal');
  btn.disabled = true;
  try {
    await api(`meals/${editing}/copy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: todayISO() }),
    });
    viewDate = '';
    closeSheets();
    document.querySelector('button[data-view="today"]').click();
    await refresh();
    toast('Copied to today');
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('btn-add-item').addEventListener('click', () => {
  // A blank row has no density to scale from, so start it in manual mode:
  // otherwise its macro inputs are read-only and entering grams computes
  // nothing. (Rows from an estimate with no weight already do the same.)
  compItems.push({ name: '', grams: 0, calories: 0, protein: 0, carbs: 0, fat: 0,
                   fiber: 0, _manual: true });
  renderCompEditor();
  const rows = $('r-items').querySelectorAll('.item-row');
  if (rows.length) rows[rows.length - 1].querySelector('.ir-name').focus();
});

function closeSheets() {
  $('health-guide-sheet').hidden = true;
  $('review-sheet').hidden = true;
  $('review-sheet').dataset.editing = '';
  $('review-sheet').dataset.source = '';
  $('manual-sheet').hidden = true;
  $('add-sheet').hidden = true;
  $('copy-group-sheet').hidden = true;
  copySourceGroup = null;
  addTarget = null;
  reviewScope = null;
  if ($('add-scope')) $('add-scope').hidden = true;
  if ($('manual-scope')) $('manual-scope').hidden = true;
  if ($('r-scope')) $('r-scope').hidden = true;
  document.body.style.overflow = '';
}

// Backdrop tap-to-dismiss. The sheet's own `.sheet` panel is a child of the
// backdrop and has no id, so `e.target.id === <backdrop id>` alone is not
// enough: a click that lands inside the panel but whose handler REPLACED the
// sheet mid-dispatch also reaches this bubble handler on its way up, by which
// point `e.target` is an orphaned node that is no longer inside the backdrop —
// and the `id` test then passes. That is how a tap on a Frequently-logged chip
// closed the Add sheet and dropped straight back to the day view: the chip
// handler hid the backdrop and opened the review sheet, then this stale check
// closed everything. Hit-test the actual pointer position instead, so "was the
// tap on the dim area?" is answered from geometry rather than a mutated tree.
function backdropTapCloses(e, sheetId, closer) {
  if (e.target.id !== sheetId) return false;
  const sheet = $(sheetId).querySelector('.sheet');
  if (sheet) {
    const r = sheet.getBoundingClientRect();
    if (e.clientX >= r.left && e.clientX <= r.right
        && e.clientY >= r.top && e.clientY <= r.bottom) return false;
  }
  closer();
  return true;
}

$('btn-cancel-review').addEventListener('click', closeSheets);
$('review-sheet').addEventListener('click', (e) => {
  backdropTapCloses(e, 'review-sheet', closeSheets);
});

// The grab handle is a standard bottom-sheet affordance, so it must actually
// work: drag down (past ~80px) or tap it to dismiss. Cancel buttons stay for
// keyboard/accessibility and for the provider form where a stray gesture
// would discard typed credentials.
const SHEET_CLOSERS = {
  'provider-sheet': () => closeProviderSheet(),
  'add-sheet': () => { clearStaged(); closeSheets(); },
  'review-sheet': () => closeSheets(),
  'manual-sheet': () => closeSheets(),
  'health-guide-sheet': () => closeSheets(),
  'copy-group-sheet': () => closeSheets(),
};

// ------------------------------------------------------------ sheet dialogs
// Every .sheet-backdrop is a modal dialog. Track the visible sheet so focus
// can move in, Tab can be trapped, Escape can close, and the page behind can
// be made inert. A MutationObserver catches every open/close path (buttons,
// backdrop taps, grab drags, save handlers) without changing each one.
let sheetOpener = null;

function sheetFocusable(root) {
  return [...root.querySelectorAll(
    'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter(el => !el.disabled && !el.hidden && el.tabIndex !== -1
      && el.getClientRects().length > 0);
}

function setPageInert(active) {
  for (const el of document.body.children) {
    el.inert = el !== active;
  }
}

function clearPageInert() {
  for (const el of document.body.children) el.inert = false;
}

function syncSheetA11y() {
  const visible = [...document.querySelectorAll('.sheet-backdrop')]
    .filter(el => !el.hidden);
  const top = visible[visible.length - 1] || null;
  if (top) {
    if (!sheetOpener) {
      const active = document.activeElement;
      if (active && active !== document.body && !active.closest('.sheet-backdrop')) {
        sheetOpener = active;
      }
    }
    setPageInert(top);
    document.body.style.overflow = 'hidden';
    const panel = top.querySelector('.sheet');
    if (panel && !panel.contains(document.activeElement)) {
      const first = sheetFocusable(panel)[0];
      if (first) first.focus();
    }
  } else {
    clearPageInert();
    document.body.style.overflow = '';
    if (sheetOpener && document.contains(sheetOpener)
        && !sheetOpener.disabled && sheetOpener.getClientRects().length) {
      sheetOpener.focus();
    }
    sheetOpener = null;
  }
}

const sheetObserver = new MutationObserver(syncSheetA11y);
document.querySelectorAll('.sheet-backdrop').forEach((el) => {
  sheetObserver.observe(el, { attributes: true, attributeFilter: ['hidden'] });
});

document.addEventListener('keydown', (e) => {
  const visible = [...document.querySelectorAll('.sheet-backdrop')]
    .filter(el => !el.hidden);
  if (!visible.length) return;
  const top = visible[visible.length - 1];
  if (e.key === 'Escape') {
    e.preventDefault();
    (SHEET_CLOSERS[top.id] || closeSheets)();
    return;
  }
  if (e.key !== 'Tab') return;
  const panel = top.querySelector('.sheet');
  if (!panel) return;
  const items = sheetFocusable(panel);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1];
  const inside = panel.contains(document.activeElement);
  if (e.shiftKey && (!inside || document.activeElement === first)) {
    e.preventDefault(); last.focus();
  } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
    e.preventDefault(); first.focus();
  }
});

let grabDrag = null;

function resetSheetMotion(sheet) {
  sheet.style.transition = '';
  sheet.style.transform = '';
}

document.querySelectorAll('.sheet-grab').forEach((grab) => {
  grab.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const sheet = grab.closest('.sheet');
    const backdrop = grab.closest('.sheet-backdrop');
    if (!sheet || !backdrop) return;
    grabDrag = { sheet, backdrop, startY: e.clientY, dy: 0,
                 moved: false, pointerId: e.pointerId };
    sheet.style.transition = 'none';
    grab.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  grab.addEventListener('pointermove', (e) => {
    if (!grabDrag || e.pointerId !== grabDrag.pointerId) return;
    const dy = Math.max(0, e.clientY - grabDrag.startY);
    if (Math.abs(e.clientY - grabDrag.startY) > 4) grabDrag.moved = true;
    grabDrag.dy = dy;
    grabDrag.sheet.style.transform = `translateY(${dy}px)`;
  });
  const finish = (e) => {
    if (!grabDrag || (e.pointerId != null && e.pointerId !== grabDrag.pointerId)) return;
    const { sheet, backdrop, dy, moved } = grabDrag;
    grabDrag = null;
    if (dy > 80 || !moved) {
      // Tap or a committed swipe: slide out, then run the sheet's own closer so
      // drafts/photo state are cleaned up exactly like the Cancel button does.
      sheet.style.transition = 'transform .18s ease';
      sheet.style.transform = 'translateY(100%)';
      const id = backdrop.id;
      setTimeout(() => {
        (SHEET_CLOSERS[id] || closeSheets)();
        resetSheetMotion(sheet);
      }, 170);
    } else {
      sheet.style.transition = 'transform .2s ease';
      sheet.style.transform = '';
      setTimeout(() => { sheet.style.transition = ''; }, 220);
    }
  };
  grab.addEventListener('pointerup', finish);
  grab.addEventListener('pointercancel', finish);
});

let reviewSaveBusy = false;

// Shared by "Add to log"/"Save changes" and "Save & add another food". The
// second path saves the current food, then reopens the Add sheet scoped to the
// group it landed in, so a multi-photo meal never needs a trip back to Today.
async function saveReview({ addAnother = false } = {}) {
  if (reviewSaveBusy) return;
  reviewSaveBusy = true;
  try {
    const cleanComps = compItems
      .filter(i => (i.name || +i.grams || +i.calories))
      // _unit/_manual are view state; the server only stores real nutrition fields.
      .map(({ _unit, _manual, _status, ...rest }) => rest);
    const scope = reviewScope;
    // Declared before first use: `editingId` is a `const` further down this
    // function, so reading it above sits in the temporal dead zone and threw
    // "Cannot access 'editingId' before initialization" on EVERY save — the
    // Save button did nothing but show an error toast. (The service worker is
    // network-first, so a deploy made this break the live app for all users at
    // once; it is the same class of regression as the openReview one above,
    // where a name that is only a destructured alias was used bare.)
    const editingId = $('review-sheet').dataset.editing;
    const payload = {
      description: $('r-desc').value.trim(),
      date: $('r-date').value || (scope && scope.date) || viewDate || undefined,
      time: $('r-time').value || (scope && scope.time) || undefined,
      source: $('review-sheet').dataset.source || 'photo',
    };
    // New meals: carry the model's pre-calibration payload through to the
    // server (stored as raw_json, the calibrator's measurement baseline).
    // Editing never rewrites it -- PATCH reads it from the saved meal row.
    if (!editingId && reviewRaw) payload.raw = reviewRaw;
    if (cleanComps.length) {
      payload.items = cleanComps;
      const t = sumComps();
      payload.calories = t.calories; payload.protein = t.protein;
      payload.carbs = t.carbs; payload.fat = t.fat; payload.fiber = t.fiber;
    } else {
      payload.calories = Number($('r-cal').value) || 0;
      payload.protein = Number($('r-pro').value) || 0;
      payload.carbs = Number($('r-car').value) || 0;
      payload.fat = Number($('r-fat').value) || 0;
      payload.fiber = Number($('r-fib') ? $('r-fib').value : 0) || 0;
      // An explicit empty list tells the server to clear the old components;
      // omitting `items` left the deleted rows in place.
      if (editingId) payload.items = [];
    }
    // 0 kcal is fine for supplements; refuse only a completely empty entry.
    if (payload.calories < 0) { toast('Calories cannot be negative', true); return; }
    if (!payload.calories && !payload.description && !cleanComps.length) {
      toast('Add a description or at least one component', true); return;
    }

    let savedId = editingId ? Number(editingId) : null;
    try {
      // Provenance travels WITH the meal on a new save (provider, model and
      // the estimate's confidence). Without it, "correction recorded" toasts
      // and the accuracy page lied: every saved meal looked hand-typed
      // (empty provider), so the calibrator never saw its training signal.
      // Editing does NOT resend provenance: PATCH takes it from the row.
      if (editingId) {
        await api(`meals/${editingId}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } else {
        if (reviewProvider) payload.provider = reviewProvider;
        if (reviewModel) payload.model = reviewModel;
        if (reviewConfidence != null) payload.confidence = reviewConfidence;
        const res = await api('meals', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({}, payload,
            stagedForSave.length ? { photos: stagedForSave }
                                 : { photo_path: pendingPhoto })),
        });
        savedId = res.id;
        stagedForSave = [];
        clearStaged();
        pendingPhoto = null;
      }
      closeSheets();
      await refresh();

      if (addAnother) {
        const group = savedId ? findGroupForMeal(savedId) : null;
        if (group) {
          openAddSheet(scopeForGroup(group));
          toast(`Saved — add the next food to ${groupLabel(group)}`);
        } else {
          openAddSheet();
          toast('Saved — add another food');
        }
        return;
      }

      if (editingId) toast('Updated — correction recorded');
      else if (scope) toast(`Added to ${scope.label}`);
      else toast('Logged');
    } catch (err) { toast(err.message, true); }
  } finally {
    reviewSaveBusy = false;
  }
}

guardClick('btn-save-review', () => saveReview());
guardClick('btn-save-another', () => saveReview({ addAnother: true }));

// -------------------------------------------------------------- manual entry
// (Manual entry is opened from the Add-meal sheet's 'Manual' button.)
$('btn-cancel-manual').addEventListener('click', closeSheets);
$('manual-sheet').addEventListener('click', (e) => {
  backdropTapCloses(e, 'manual-sheet', closeSheets);
});

guardClick('btn-save-manual', async () => {
  const scope = addTarget;
  const payload = {
    description: $('m-desc').value.trim(),
    calories: Number($('m-cal').value) || 0,
    protein: Number($('m-pro').value) || 0,
    carbs: Number($('m-car').value) || 0,
    fat: Number($('m-fat').value) || 0,
    fiber: Number($('m-fib') ? $('m-fib').value : 0) || 0,
    source: 'manual',
    date: scope ? scope.date : (viewDate || undefined),
    time: scope ? scope.time : undefined,
  };
  if (payload.calories < 0) { toast('Calories cannot be negative', true); return; }
  if (!payload.calories && !payload.description) {
    toast('Add a description for a 0 kcal entry', true); return;
  }
  try {
    await api('meals', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    closeSheets();
    toast(scope ? `Added to ${scope.label}` : 'Logged');
    await refresh();
  } catch (err) { toast(err.message, true); }
});

// ------------------------------------------------------- unified add-meal
// One entry point that composes inputs: N photos (plate and/or Nutrition Facts
// label) + optional free text. Sending them together lets the model use the
// label's measured values and the note's stated portion instead of guessing.
let stagedPhotos = [];   // {blob, url} before upload
let stagedForSave = [];  // server temp paths returned by estimate-meal

function renderTray() {
  const tray = $('photo-tray');
  if (!tray) return;
  tray.innerHTML = stagedPhotos.map((ph, i) => `
    <div class="thumb-wrap">
      <img src="${ph.url}" alt="photo ${i + 1}">
      <button class="thumb-x" data-drop="${i}" aria-label="Remove photo">&times;</button>
    </div>`).join('') +
    (stagedPhotos.length ? '' :
      '<p class="hint tray-empty">No photos yet — the food itself or its nutrition label both work.</p>');
}

let quickFoods = [];

// Foods this user logs most often, from their own history. Loaded when the Add
// sheet opens; tapping one opens the review prefilled, with no model call.
async function loadQuickFoods() {
  const wrap = $('quick-wrap'), host = $('quick-chips');
  if (!wrap || !host) return;
  try {
    const data = await api('quick-foods?limit=12');
    quickFoods = data.foods || [];
    host.innerHTML = quickFoods.map((f, i) => {
      // Name is the generic food; the brand/weight detail is the second line in
      // review. Uses are shown so frequency ranking is visible, not magic.
      const uses = +(f.uses || 0);
      const tip = f.detail ? `${f.detail} · logged ${uses}×` : `Logged ${uses}×`;
      return `<button class="chip" data-qf="${i}" title="${esc(tip)}">${esc(f.name)}`
        + `<small>${fmt(f.calories)} kcal${uses > 1 ? ` · ×${uses}` : ''}</small></button>`;
    }).join('');
    wrap.hidden = quickFoods.length === 0;
  } catch (_) {
    wrap.hidden = true;      // a failed lookup must never block manual logging
  }
}

$('quick-chips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-qf]');
  if (!b) return;
  const f = quickFoods[+b.dataset.qf];
  if (!f) return;
  const item = { name: f.name, detail: f.detail || '', grams: f.grams,
                 calories: f.calories, protein: f.protein, carbs: f.carbs,
                 fat: f.fat, fiber: f.fiber };
  const scope = addTarget;
  clearStaged();
  stagedForSave = [];
  $('add-sheet').hidden = true;
  openReview({
    estimate: { description: f.name, items: [item], calories: f.calories,
                protein: f.protein, carbs: f.carbs, fat: f.fat, fiber: f.fiber },
    source: 'relog',
    addTo: scope,
  });
  toast(scope ? `${f.name} — adding to ${scope.label}` : `${f.name} — check the portion`);
});

let stagedEpoch = 0;
let stagedPendingBytes = 0;
let stagedPendingCount = 0;

function clearStaged() {
  stagedEpoch++;
  for (const ph of stagedPhotos) {
    if (ph.url.startsWith('blob:') && URL.revokeObjectURL) URL.revokeObjectURL(ph.url);
  }
  stagedPhotos = [];
  stagedPendingBytes = 0;
  stagedPendingCount = 0;
}

function openAddSheet(scope = null) {
  // Start every entry from a clean slate. Clearing on OPEN rather than on each
  // exit path matters because saves close via inline code (not closeSheets)
  // and cancels come from several buttons -- any one of them forgetting a reset
  // used to leave the previous meal's note sitting in the box, ready to be
  // estimated again as if it were the new one.
  addTarget = scope || null;
  $('a-text').value = '';
  clearStaged();
  stagedForSave = [];

  const title = $('add-sheet-title');
  if (title) title.textContent = scope ? `Add food to ${scope.label}` : 'Add food';
  const banner = $('add-scope');
  if (banner) {
    banner.hidden = !scope;
    banner.textContent = scope
      ? `Joins the ${scope.label} group — saved as another food there.`
      : '';
  }
  const hint = $('add-sheet-hint');
  if (hint) {
    hint.textContent = scope
      ? 'Photograph this food on its own — plus its Nutrition Facts panel if it has one — or describe it. It joins the group above.'
      : 'Combine whatever you have — a photo of the plate, a photo of the Nutrition Facts panel, and a note on how much you ate. The more inputs, the better the estimate.';
  }

  $('add-sheet').hidden = false;
  document.body.style.overflow = 'hidden';
  renderTray();
  loadQuickFoods();
}

$('btn-add-meal').addEventListener('click', () => openAddSheet());
$('btn-add-meal-fab').addEventListener('click', () => openAddSheet());
$('btn-cancel-add').addEventListener('click', () => { clearStaged(); closeSheets(); });
$('add-sheet').addEventListener('click', (e) => {
  backdropTapCloses(e, 'add-sheet', () => { clearStaged(); closeSheets(); });
});

const MAX_PHOTO_BYTES = 12 * 1024 * 1024;
// The server caps the whole multipart request at 20 MB. Leave headroom for the
// multipart boundaries and text field so a 4-photo selection cannot pass the
// client check and then fail with a 413.
const MAX_PHOTO_TOTAL_BYTES = 18 * 1024 * 1024;

function stagedBytes() {
  return stagedPhotos.reduce((a, ph) => a + ((ph.blob && ph.blob.size) || 0), 0);
}

function stageFile(file) {
  return new Promise((resolve) => {
    if (!file) { resolve(false); return; }
    if (file.size > MAX_PHOTO_BYTES) {
      toast('Image too large (max 12MB)', true); resolve(false); return;
    }
    if (stagedPhotos.length + stagedPendingCount >= 4) {
      toast('Up to 4 photos per food', true); resolve(false); return;
    }
    if (stagedBytes() + stagedPendingBytes + file.size > MAX_PHOTO_TOTAL_BYTES) {
      toast('Those photos are too large together (max 18MB total) — remove one or use a smaller image', true);
      resolve(false); return;
    }
    const epoch = stagedEpoch;
    stagedPendingBytes += file.size;
    stagedPendingCount++;
    const reader = new FileReader();
    reader.onload = () => {
      if (epoch !== stagedEpoch) { resolve(false); return; }
      stagedPendingBytes -= file.size;
      stagedPendingCount--;
      stagedPhotos.push({ blob: file, url: reader.result });
      renderTray();
      resolve(true);
    };
    reader.onerror = () => {
      if (epoch === stagedEpoch) {
        stagedPendingBytes -= file.size;
        stagedPendingCount--;
      }
      resolve(false);
    };
    reader.readAsDataURL(file);
  });
}

$('btn-take-photo').addEventListener('click', () => $('file-input-cam').click());
$('btn-pick-photo').addEventListener('click', () => $('file-input').click());
$('btn-recrop').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', async (e) => {
  const files = [...(e.target.files || [])];
  e.target.value = '';
  if (!$('review-sheet').hidden) {
    // "Choose different photo" in the review sheet: replace the photo under
    // review and re-estimate it, keeping the same add target.
    if (!files.length) return;
    clearStaged();
    stagedForSave = [];
    if (await stageFile(files[0])) runEstimate();
    return;
  }
  files.forEach(stageFile);
});
$('file-input-cam').addEventListener('change', (e) => {
  stageFile(e.target.files && e.target.files[0]);
  e.target.value = '';
});
$('photo-tray').addEventListener('click', (e) => {
  const b = e.target.closest('[data-drop]'); if (!b) return;
  const [ph] = stagedPhotos.splice(+b.dataset.drop, 1);
  if (ph && ph.url.startsWith('blob:')) URL.revokeObjectURL(ph.url);
  renderTray();
});

async function runEstimate() {
  const text = $('a-text').value.trim();
  if (!stagedPhotos.length && !text) {
    toast('Add a photo or describe what you ate', true); return;
  }
  loading(true, 'Estimating\u2026');
  try {
    const form = new FormData();
    for (const ph of stagedPhotos) {
      form.append('photos', ph.blob, (ph.blob && ph.blob.name) || 'meal.jpg');
    }
    if (text) form.append('text', text);
    // Route through api() so a 401 still starts the login redirect, with the
    // longer timeout the model needs.
    const data = await api('estimate-meal', { method: 'POST', body: form }, 75000);
    $('add-sheet').hidden = true;
    stagedForSave = data.temp_photos || [];
    openReview(Object.assign({}, data, {
      previewUrl: stagedPhotos.length ? stagedPhotos[0].url : null,
      addTo: addTarget,
    }));
  } catch (err) {
    toast(err.message, true);
  } finally {
    loading(false);
  }
}

$('btn-estimate-meal').addEventListener('click', runEstimate);

// Exact macros read off a label by the user \u2014 skips the model entirely,
// which is the most accurate path available.
$('btn-enter-values').addEventListener('click', () => {
  $('add-sheet').hidden = true;
  ['m-desc', 'm-cal', 'm-pro', 'm-car', 'm-fat', 'm-fib'].forEach(id => { $(id).value = ''; });
  if ($('manual-title')) {
    $('manual-title').textContent = addTarget ? `Add food to ${addTarget.label}` : 'Log manually';
  }
  if ($('manual-scope')) {
    $('manual-scope').hidden = !addTarget;
    $('manual-scope').textContent = addTarget
      ? `Joins the ${addTarget.label} group — saved as another food there.`
      : '';
  }
  $('manual-sheet').hidden = false;
  document.body.style.overflow = 'hidden';
});

// -------------------------------------------------------------------- weight
guardClick('btn-weight', async () => {
  const value = Number($('w-value').value);
  if (!value) { toast('Enter a weight first', true); return; }
  try {
    // Send the raw entry plus its unit; server stores canonical kg.
    const res = await api('weight', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value, unit: U.imperial ? 'lb' : 'kg',
        date: viewDate || undefined }),
    });
    $('w-value').value = '';
    dockPrefill = false;
    const delta = Number(res.delta) || 0;
    toast(res.adapted
      ? (delta
          ? `Weight logged · target moved to ${fmt(res.target)} kcal (${delta > 0 ? '+' : ''}${delta})`
          : `Weight logged · target set to ${fmt(res.target)} kcal`)
      : 'Weight logged');
    await refresh();
  } catch (err) { toast(err.message, true); }
});

// ------------------------------------------------------------- weight dock
// Prefill the last weigh-in so logging daily is one tap, and turn the Log
// button amber when it has been >7 days -- the adaptive target degrades fast
// without fresh data, so this nudge matters more than a badge would.
const STALE_WEIGHT_DAYS = 7;
let dockPrefill = false;      // true while the field shows an untouched prefill

function syncWeightDock() {
  const el = $('w-value');
  if (!el) return;
  el.placeholder = `weight (${U.wUnitLabel()})`;

  const lw = state?.last_weight;
  // Only prefill when the user hasn't started typing, so we never clobber an
  // entry mid-edit (refresh() runs on every save and view change).
  if (!dockPrefill && !el.value && lw && lw.days_ago >= 1) {
    el.value = U.weightShort(lw.kg);
    dockPrefill = true;
  } else if (dockPrefill && el.value && !lw) {
    el.value = ''; dockPrefill = false;
  }
  // Once today's weight exists there is nothing to prefill or nag about.
  if (lw && lw.days_ago === 0) {
    if (dockPrefill) { el.value = ''; dockPrefill = false; }
    el.placeholder = `${U.wUnitLabel()} logged today ✓`;
  }

  el.classList.toggle('prefilled', dockPrefill);

  const btn = $('btn-weight');
  const stale = !!lw && lw.days_ago > STALE_WEIGHT_DAYS;
  if (btn) {
    btn.classList.toggle('warn', stale);
    btn.title = stale
      ? `Last weigh-in ${lw.days_ago} days ago — your target adapts best with daily weights`
      : 'Log today’s weight';
  }
  const dock = $('weight-dock');
  if (dock) dock.classList.toggle('stale', stale);
}

// Editing away from the prefill hands control back to the user.
$('w-value').addEventListener('input', () => {
  dockPrefill = false;
  $('w-value').classList.remove('prefilled');
});
// Tapping a prefilled field selects it for quick overwrite rather than making
// the user delete the old number first.
$('w-value').addEventListener('focus', () => {
  if (dockPrefill) setTimeout(() => $('w-value').select(), 30);
});

// --------------------------------------------------------------------- trend
async function loadTrend() {
  try {
    const h = await api('history?days=90');
    renderTrendStats(h);
    drawWeightChart(h);
    drawIntakeChart(h);
    renderAccuracy(h.accuracy);
  } catch (err) { toast(err.message, true); }
}

function renderTrendStats(h) {
  const w = h.weights || [];
  const last = w[w.length - 1]?.kg;
  const first = w[0]?.kg;
  const change = last != null && first != null ? last - first : null;
  const days = h.intake?.length || 0;
  const avgIn = days ? Math.round(h.intake.reduce((a, d) => a + d.calories, 0) / days) : 0;
  const avgP = days ? Math.round(h.intake.reduce((a, d) => a + d.protein, 0) / days) : 0;

  $('trend-stats').innerHTML = `
    <div class="stat"><div class="stat-k">Current</div><div class="stat-v">${last != null ? U.weightShort(last) : '–'}</div><div class="stat-s">${U.wUnitLabel()} (latest)</div></div>
    <div class="stat"><div class="stat-k">Change</div><div class="stat-v">${change == null ? '–' : (change > 0 ? '+' : '') + (U.imperial ? U.kgToLb(change).toFixed(1) : change.toFixed(1))}</div><div class="stat-s">${U.wUnitLabel()} over window</div></div>
    <div class="stat"><div class="stat-k">Avg intake</div><div class="stat-v">${avgIn || '–'}</div><div class="stat-s">kcal on ${days} logged days</div></div>
    <div class="stat"><div class="stat-k">Avg protein</div><div class="stat-v">${avgP || '–'}</div><div class="stat-s">g per day</div></div>
    <div class="stat"><div class="stat-k">Target</div><div class="stat-v">${fmt(h.target)}</div><div class="stat-s">kcal/day</div></div>`;
}

function renderAccuracy(acc) {
  const rows = Object.entries(acc || {});
  const any = rows.some(([, v]) => v.n > 0);
  $('accuracy').innerHTML = !any
    ? `<p class="hint">No corrections yet. Edit an estimate when it's off and this shows how accurate each field is — plus the bias the calibrator is compensating for.</p>`
    : rows.map(([field, v]) => v.n === 0 ? '' : `
      <div class="acc-row">
        <span>${cap(field)} <span class="muted">(${v.n} edits)</span></span>
        <b>±${v.mape}% <span class="muted">bias ${v.bias > 0 ? '+' : ''}${v.bias}%</span></b>
      </div>`).join('');
}

// ---------------------------------------------------------------- tiny charts
function prepCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  // The authored height lives in the HTML attribute, but setting canvas.height
  // below *overwrites that same attribute* -- reading it again on the next call
  // returned an already-scaled number, doubling the backing store on every
  // redraw (340 -> 680 -> ... -> 5440px after five tab switches) and pushing all
  // drawing, including the empty-state text, far outside the visible box. Cache
  // the intended CSS height on the element instead of re-reading the attribute.
  if (!canvas._cssH) canvas._cssH = Number(canvas.getAttribute('height')) || 170;
  const cssH = canvas._cssH;
  const w = Math.max(200, rect.width || 320);
  canvas.width = w * dpr;
  canvas.height = cssH * dpr;
  canvas.style.height = cssH + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, cssH);
  // Callers destructure `hh`; returning it as `h` silently shadowed nothing and
  // left every y-coordinate NaN, so both charts drew off-canvas and the Trend
  // view looked like an empty box (broken since the initial commit -- the two
  // names were never reconciled). Keep one name on both sides of this boundary.
  return { ctx, w, hh: cssH };
}

function drawWeightChart(h) {
  // Plot in the active display unit; data stays canonical kg on the server.
  const toDisp = (kg) => U.imperial ? U.kgToLb(kg) : kg;
  const pts = (h.weights || []).map(r => ({ x: new Date(r.date).getTime(), y: toDisp(r.kg) }));
  const { ctx, w, hh } = prepCanvas($('chart-weight'));
  if (pts.length < 2) {
    ctx.fillStyle = '#8b93a5'; ctx.font = '13px sans-serif';
    ctx.fillText('Log at least two weights to see the trend', 12, hh / 2);
    $('weight-sub').textContent = '';
    return;
  }
  const pad = { l: 34, r: 8, t: 10, b: 20 };
  const ys = pts.map(p => p.y);
  const lo = Math.min(...ys) - 0.4, hi = Math.max(...ys) + 0.4;
  const x0 = pts[0].x, x1 = pts[pts.length - 1].x || x0 + 1;
  const sx = (x) => pad.l + (x - x0) / (x1 - x0 || 1) * (w - pad.l - pad.r);
  const sy = (y) => hh - pad.b - (y - lo) / (hi - lo || 1) * (hh - pad.t - pad.b);

  ctx.strokeStyle = '#2a2f3a'; ctx.lineWidth = 1; ctx.fillStyle = '#8b93a5';
  ctx.font = '10px sans-serif';
  for (let i = 0; i <= 3; i++) {
    const val = lo + (hi - lo) * i / 3, y = sy(val);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillText(val.toFixed(1), 2, y + 3);
  }

  ctx.beginPath();
  pts.forEach((p, i) => i ? ctx.lineTo(sx(p.x), sy(p.y)) : ctx.moveTo(sx(p.x), sy(p.y)));
  ctx.strokeStyle = '#4ade80'; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();

  ctx.fillStyle = '#4ade80';
  pts.forEach(p => { ctx.beginPath(); ctx.arc(sx(p.x), sy(p.y), 2.4, 0, 7); ctx.fill(); });

  const slope = h.trend_slope ?? fitSlope(pts);
  if (slope != null) {
    ctx.setLineDash([5, 4]); ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(sx(x0), sy(interceptAt(pts, x0)));
    ctx.lineTo(sx(x1), sy(interceptAt(pts, x1)));
    ctx.stroke(); ctx.setLineDash([]);
    // slope is already in display-units/week because pts were converted above.
    const dec = U.imperial ? 1 : 2;
    $('weight-sub').textContent = `${slope > 0 ? '+' : ''}${slope.toFixed(dec)} ${U.wUnitLabel()}/wk`;
  }
}

function fitSlope(pts) {
  const n = pts.length;
  const mx = pts.reduce((a, p) => a + p.x, 0) / n;
  const my = pts.reduce((a, p) => a + p.y, 0) / n;
  let sxx = 0, sxy = 0;
  pts.forEach(p => { sxx += (p.x - mx) ** 2; sxy += (p.x - mx) * (p.y - my); });
  if (!sxx) return null;
  return sxy / sxx * (7 * 86400 * 1000);
}
function interceptAt(pts, x) {
  const n = pts.length;
  const mx = pts.reduce((a, p) => a + p.x, 0) / n;
  const my = pts.reduce((a, p) => a + p.y, 0) / n;
  let sxx = 0, sxy = 0;
  pts.forEach(p => { sxx += (p.x - mx) ** 2; sxy += (p.x - mx) * (p.y - my); });
  const m = sxx ? sxy / sxx : 0;
  return my + m * (x - mx);
}

function drawIntakeChart(h) {
  const days = h.intake || [];
  const { ctx, w, hh } = prepCanvas($('chart-intake'));
  if (!days.length) {
    ctx.fillStyle = '#8b93a5'; ctx.font = '13px sans-serif';
    ctx.fillText('No logged days yet', 12, hh / 2);
    return;
  }
  const pad = { l: 34, r: 6, t: 10, b: 18 };
  const max = Math.max(h.target, ...days.map(d => d.calories)) * 1.1;
  const bw = Math.max(3, (w - pad.l - pad.r) / 30 - 3);

  ctx.fillStyle = '#8b93a5'; ctx.font = '10px sans-serif'; ctx.strokeStyle = '#2a2f3a';
  for (let i = 0; i <= 2; i++) {
    const val = max * i / 2, y = hh - pad.b - (val / max) * (hh - pad.t - pad.b);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
    ctx.fillText(fmt(val), 1, y + 3);
  }

  const ty = hh - pad.b - (h.target / max) * (hh - pad.t - pad.b);
  ctx.setLineDash([4, 4]); ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(pad.l, ty); ctx.lineTo(w - pad.r, ty); ctx.stroke();
  ctx.setLineDash([]);

  days.slice(-30).forEach((d, i) => {
    const x = pad.l + i * ((w - pad.l - pad.r) / 30);
    const bh = (d.calories / max) * (hh - pad.t - pad.b);
    ctx.fillStyle = d.calories > h.target * 1.05 ? '#f87171'
      : d.calories < h.target * 0.85 ? '#60a5fa' : '#4ade80';
    ctx.fillRect(x, hh - pad.b - bh, bw, bh);
  });
}

// ------------------------------------------------------------------ settings
// Auto target = no manual pin: the input is blank and the calculated number is
// a ghost placeholder. Typing a number switches the field to manual (the form
// save persists calorie_target_locked), and clearing it returns to auto.
function setTargetCalc(lines) {
  const detail = $('s-target-calc'), list = $('s-target-calc-list');
  if (!detail || !list) return;
  list.innerHTML = (lines || []).map(line => `<li>${esc(line)}</li>`).join('');
  detail.hidden = !(lines && lines.length);
  if (detail.hidden) detail.open = false;
}

function renderTargetField() {
  const s = state?.settings || {};
  const td = state?.target_detail || {};
  const manual = !!s.calorie_target_locked;
  // Fixed mode (adaptation off, not pinned) is its own state: the active
  // target is td.target, not the adaptive proposal in td.auto_target.
  const fixed = !manual && s.auto_adapt === false;
  const autoTarget = td.auto_target != null ? td.auto_target
    : (td.target != null ? td.target : (state?.targets || {}).calories);
  const activeTarget = td.target != null ? td.target : autoTarget;
  const autoLines = (td.auto_lines || td.lines || []).join('\n');
  const input = $('s-target');
  if (!input) return;
  input.value = manual ? (s.calorie_target ?? '') : '';
  input.placeholder = manual ? ''
    : (fixed ? (activeTarget != null ? fmt(activeTarget) : 'auto')
             : (autoTarget != null ? fmt(autoTarget) : 'auto'));
  input.classList.toggle('ghost', !manual);
  input.title = manual || fixed ? (td.lines || []).join('\n') : autoLines;
  if ($('s-target-label')) $('s-target-label').title = input.title;
  $('btn-unlock').textContent = manual ? 'manual' : fixed ? 'fixed' : 'auto';
  $('btn-unlock').title = manual
    ? 'Switch back to the automatic target'
    : fixed ? 'Pin this fixed target as manual'
    : 'Pin the automatic target as manual';
  $('s-autoadapt').checked = !manual && s.auto_adapt !== false;
  $('s-autoadapt').disabled = manual;
  const hint = (manual || fixed ? td.hint : (td.auto_hint || td.hint)) || '';
  $('s-target-hint').textContent = hint;
  $('s-target-hint').hidden = !hint;
  setTargetCalc(manual || fixed ? td.lines : (td.auto_lines || td.lines));
}

// In-place settings actions (unit switch, provider save/reorder, target
// auto/manual) must not throw away edits the user has not saved yet. Snapshot
// the editable controls and put them back after a re-render.
const SETTINGS_FORM_FIELDS = [
  's-units', 's-timefmt', 's-gap', 's-sex', 's-age', 's-height-cm',
  's-height-ft', 's-height-in', 's-activity', 's-rate', 's-protein',
  's-fatpct', 's-target', 's-autoadapt', 's-calibrate', 's-jev',
  's-photo-retention',
];

function snapshotSettingsForm() {
  const snap = {};
  for (const id of SETTINGS_FORM_FIELDS) {
    const el = $(id);
    if (!el) continue;
    snap[id] = el.type === 'checkbox' ? el.checked : el.value;
  }
  return snap;
}

function restoreSettingsForm(snap, skip = []) {
  for (const [id, value] of Object.entries(snap)) {
    if (skip.includes(id)) continue;
    const el = $(id);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = value; else el.value = value;
  }
  // A typed target is local UI state (manual until Save); re-run the input
  // handler so the button, hint and autoadapt checkbox match the restored value.
  const target = $('s-target');
  if (target && !skip.includes('s-target') && target.value.trim() !== '') {
    target.dispatchEvent(new Event('input'));
  }
}

function renderSettings(opts = {}) {
  const snap = opts.preserve ? snapshotSettingsForm() : null;
  const s = state.settings || {};
  // When preserving, the unit dropdown is the user's unsaved choice; the
  // refreshed state may still carry the old server value. Derive the display
  // unit from the snapshot so labels/steps/hidden fields match the restored
  // inputs (and keep state in step for the rest of the render).
  const imp = snap && snap['s-units'] ? snap['s-units'] === 'imperial' : U.imperial;
  if (snap && snap['s-units']) state.settings.units = imp ? 'imperial' : 'metric';
  $('s-units').value = imp ? 'imperial' : 'metric';
  if ($('s-timefmt')) $('s-timefmt').value = s.time_format === '24h' ? '24h' : '12h';
  if ($('s-gap')) $('s-gap').value = s.meal_gap_minutes ?? 30;
  $('s-sex').value = s.sex || 'male';
  $('s-age').value = s.age ?? 35;

  // Height: metric = one cm field; imperial = feet + inches fields.
  const cm = s.height_cm ?? 178;
  if (imp) {
    const totalIn = Math.round(cm / CM_PER_IN);
    $('s-height-ft').value = Math.floor(totalIn / 12);
    $('s-height-in').value = totalIn % 12;
  } else {
    $('s-height-cm').value = Math.round(cm);
  }
  $('height-metric-field').hidden = imp;
  $('height-imperial-field').hidden = !imp;

  const activity = String(s.activity_factor ?? 1.35);
  $('s-activity').value = ['1.2', '1.35', '1.5', '1.7', '1.9'].includes(activity)
    ? activity : '1.35';

  // Weekly goal: stored kg/wk; show lb when imperial (with a finer step).
  const rateKg = s.weekly_rate_kg ?? -0.5;
  $('s-rate').value = imp ? +(U.kgToLb(rateKg)).toFixed(1) : rateKg;
  // Update only the label's text node — assigning .textContent on the <label>
  // would wipe out the nested <input id="s-rate"> it wraps.
  $('s-rate-label').firstChild.textContent = imp ? 'Weekly change (lb)' : 'Weekly change (kg)';
  $('s-rate').step = imp ? '0.2' : '0.05';
  $('s-rate').min = imp ? '-3.3' : '-1.5';
  $('s-rate').max = imp ? '2.2' : '1';

  // Protein goal: canonical g/kg; imperial profiles read/enter g/lb, so the
  // ratio is converted at the display edge just like body weight and height.
  const proteinKg = s.protein_g_per_kg ?? 1.8;
  const proteinShown = U.proteinToDisplay(proteinKg);
  $('s-protein').value = imp ? +Number(proteinShown).toFixed(2) : proteinKg;
  $('s-protein').step = imp ? '0.02' : '0.1';
  $('s-protein').min = imp ? '0.36' : '0.8';
  $('s-protein').max = imp ? '1.36' : '3';
  if ($('s-protein-label')) {
    $('s-protein-label').textContent = imp ? 'Protein (g per lb)' : 'Protein (g per kg)';
  }
  $('s-fatpct').value = s.fat_calorie_pct ?? 0.25;
  renderTargetField();
  $('s-calibrate').checked = s.calibrate_estimates !== false;
  // The Jev opt-in only matters when the operator enabled the capability.
  $('s-jev-wrap').hidden = !s.jev_available;
  $('s-jev').checked = s.jev_crosscheck === true;
  if ($('s-photo-retention')) {
    $('s-photo-retention').value = String(s.photo_retention_months ?? 12);
  }
  syncWeightDock();

  const buildLine = $('app-build-line');
  if (buildLine) {
    // Prefer the real version stamp from the server (tag + publish date).
    // Fall back to the asset token (app.js mtime) for shells served before
    // the server knew about /api/state.build.
    const b = (state && state.build) || {};
    const token = document.querySelector('meta[name="app-build"]')?.content || '';
    const ms = Number(token) * 1000;
    let text = '';
    if (b.version) {
      text = `Version ${b.version}`;
      if (b.released) {
        // Release stamps are ISO instants; show a local calendar day.
        const d = new Date(b.released);
        const day = isFinite(d.getTime())
          ? d.toLocaleDateString(undefined, { dateStyle: 'medium' })
          : b.released;
        text += ` · published ${day}`;
      }
      if (b.source === 'git' || b.source === 'unknown') {
        text += ' · development build';
      }
    } else if (token && !token.startsWith('__') && isFinite(ms)) {
      text = `Build ${new Date(ms).toLocaleString()}`;
    }
    buildLine.textContent = text;
    buildLine.hidden = !text;
  }

  renderProviders();
  renderHealthToken();
  if (snap) restoreSettingsForm(snap, opts.skip || []);
}

function renderHealthToken() {
  const s = state?.settings || {};
  const configured = !!s.health_token_set;
  $('health-token-state').textContent = configured
    ? 'Token configured — revoke it to rotate the credential.'
    : 'No token yet.';
  $('btn-health-token').innerHTML = iconSvg('plus') +
    (configured ? 'Regenerate token' : 'Generate token');
  $('btn-health-revoke').hidden = !configured;

  const hx = state?.health_export || {};
  const status = $('health-export-status');
  if (configured) {
    const bits = [];
    if (hx.today_confirmed) {
      bits.push('Today is already confirmed exported — running the Shortcut again would duplicate Health samples.');
    } else if (hx.today_requested) {
      bits.push('Today was requested but not confirmed; re-run only if the Shortcut failed.');
    }
    bits.push(hx.last_export_date
      ? `Last confirmed export: ${hx.last_export_date}.`
      : 'No confirmed export yet.');
    if (hx.pending_count) {
      bits.push(`${hx.pending_count} day${hx.pending_count === 1 ? '' : 's'} pending.`);
    }
    status.textContent = bits.join(' ');
    status.hidden = false;
    status.classList.toggle('warn', !!(hx.today_confirmed || hx.today_requested || hx.pending_count));
  } else {
    status.hidden = true;
    status.textContent = '';
  }

  const origin = location.origin;
  $('health-pending-url').textContent = origin + '/health/pending';
  document.querySelectorAll('.health-endpoint-pending').forEach(el => {
    el.textContent = origin + '/health/pending';
  });
  document.querySelectorAll('.health-endpoint-ack').forEach(el => {
    el.textContent = origin + '/health/ack';
  });
}

$('btn-health-token').addEventListener('click', async () => {
  try {
    const data = await api('health/token', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    $('health-token').value = data.token || '';
    $('health-token-reveal').hidden = !data.token;
    await refresh();
    toast('Token generated — copy it now');
  } catch (err) { toast(err.message, true); }
});

$('btn-health-revoke').addEventListener('click', async () => {
  if (!confirm('Revoke the Apple Health token? Existing Shortcuts will stop working.')) return;
  try {
    await api('health/token', { method: 'DELETE' });
    $('health-token').value = '';
    $('health-token-reveal').hidden = true;
    await refresh();
    renderHealthToken();
    toast('Apple Health token revoked');
  } catch (err) { toast(err.message, true); }
});

$('btn-copy-health-token').addEventListener('click', async () => {
  const value = $('health-token').value;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    toast('Token copied');
  } catch (_) {
    $('health-token').select();
    try { document.execCommand('copy'); toast('Token copied'); }
    catch (err) { toast('Select and copy the token manually', true); }
  }
});

$('btn-health-guide').addEventListener('click', () => {
  $('health-guide-sheet').hidden = false;
  document.body.style.overflow = 'hidden';
});
$('btn-health-guide-close').addEventListener('click', closeSheets);
$('health-guide-sheet').addEventListener('click', (e) => {
  backdropTapCloses(e, 'health-guide-sheet', closeSheets);
});

$('btn-health-copy-steps').addEventListener('click', async () => {
  const origin = location.origin;
  const steps = [
    'Apple Health Shortcut',
    '',
    '1. Generate a token in FoodLogger Settings > Apple Health and copy it.',
    '2. Shortcuts > + > Get Contents of URL',
    '   URL: ' + origin + '/health/pending',
    '   Method: GET',
    '   Header: Authorization: Bearer <paste token>',
    '3. Repeat with Each item in pending:',
    '   - Log Health Sample for Dietary Energy (kcal), Protein (g),',
    '     Carbohydrates (g), Total Fat (g), Fiber (g).',
    '   - Set each sample date to item.sample_at.',
    '   - Optional: weight.kg -> Body Mass; body_fat_pct -> Body Fat Percentage.',
    '4. After each day, POST ' + origin + '/health/ack',
    '   Header: Authorization: Bearer <paste token>',
    '   JSON body: {"dates": [item.date]}',
    '5. Run daily; confirmed days are skipped.',
    '',
    'The app cannot see whether HealthKit saved a sample; only /health/ack confirms it.',
  ].join('\n');
  try {
    await navigator.clipboard.writeText(steps);
    toast('Setup steps copied');
  } catch (_) {
    toast('Could not copy; use the steps on screen', true);
  }
});

// Provider presets. `base` is a UI convenience only: blank means "let the
// server use its env/default" (relevant for Qwen Token Plan hosts).
const PROVIDER_PRESETS = {
  openrouter: { label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: '' },
  qwenplan: { label: 'Qwen Token Plan', base: '', model: 'qwen3.8-flash' },
  openai: { label: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  groq: { label: 'Groq', base: 'https://api.groq.com/openai/v1',
          model: 'meta-llama/llama-4-scout-17b-16e-instruct' },
  gemini: { label: 'Google Gemini',
            base: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' },
  ollama: { label: 'Ollama', base: 'http://127.0.0.1:11434',
            model: 'llama3.2-vision:11b' },
  custom: { label: 'OpenAI-compatible', base: '', model: '' },
  stub: { label: 'Offline placeholder', base: '', model: '' },
};

let providerEditId = null;      // null = adding; otherwise the saved entry's id
let providerModels = new Map(); // model id -> metadata returned by /provider/models

function providerLabel(kind) {
  return (PROVIDER_PRESETS[kind] && PROVIDER_PRESETS[kind].label) ||
    (kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : 'Provider');
}

function providerNeedsKey(kind) {
  // Custom endpoints may be unauthenticated (LM Studio, a local gateway, ...).
  return !['ollama', 'stub', 'custom'].includes(kind);
}

function providerAcceptsKey(kind) {
  return !['ollama', 'stub'].includes(kind);
}

function providerBadge(p, st) {
  if (p.enabled === false) return 'off';
  if (st.configured) return 'ready';
  if (p.has_key || p.key_source) return 'check';
  if (providerNeedsKey(p.kind)) return 'no key';
  return 'offline';
}

function priceLabel(pricing) {
  if (!pricing || pricing.prompt == null || pricing.prompt === '') return '';
  const n = Number(pricing.prompt);
  if (!isFinite(n)) return '';
  if (n === 0) return 'free';
  return '$' + (n * 1e6).toFixed(2) + '/M';
}

function modelLabel(m) {
  const bits = [];
  if (m.name && m.name !== m.id) bits.push(m.name);
  if (m.context_length) {
    const n = Number(m.context_length);
    bits.push(n >= 1000 ? Math.round(n / 1000) + 'k ctx' : n + ' ctx');
  }
  const price = priceLabel(m.pricing);
  if (price) bits.push(price);
  if (m.vision === true) bits.push('vision');
  return bits.join(' · ');
}

function providerStatusKey(p) {
  return (p.shared_by || '') + '|' + (p.id || '');
}

function renderProviders() {
  const host = $('provider-list');
  if (!host) return;
  const list = state?.settings?.providers || [];
  const shared = state?.settings?.shared_providers || [];
  const status = {};
  (state?.providers || []).forEach(p => { status[providerStatusKey(p)] = p; });

  const empty = $('provider-empty');
  empty.hidden = list.length > 0;
  const emptyText = empty.querySelector('p');
  if (emptyText) {
    emptyText.textContent = shared.length
      ? 'No provider of your own yet — estimates fall back to the shared connections below.'
      : 'No AI provider yet — estimates use the offline placeholder.';
  }

  host.innerHTML = list.map((p, i) => {
    const st = status[providerStatusKey(p)] || {};
    const badge = providerBadge(p, st);
    const keyNote = p.key_source === 'saved' ? 'key saved'
      : p.key_source === 'env' ? 'server key'
      : providerNeedsKey(p.kind) ? 'no key' : '';
    const shareNote = (p.shared && p.enabled !== false) ? 'shared with everyone' : '';
    const sub = [p.model || 'default model', keyNote, shareNote].filter(Boolean).join(' · ')
      + (p.base_url ? ' · ' + p.base_url : '');
    return `<div class="prov-row${p.enabled === false ? ' prov-off' : ''}" data-id="${esc(p.id)}">
      <div class="prov-top">
        <span class="prov-name">${esc(providerLabel(p.kind))}</span>
        <span class="badge ${badge === 'ready' ? 'on' : ''}">${badge}</span>
        <span class="prov-actions">
          <label class="prov-en"><input type="checkbox" data-toggle="${esc(p.id)}"
            ${p.enabled === false ? '' : 'checked'}>use</label>
          <button class="ghost tiny" data-up="${esc(p.id)}" ${i === 0 ? 'disabled' : ''}
            aria-label="Move up">↑</button>
          <button class="ghost tiny" data-down="${esc(p.id)}" ${i === list.length - 1 ? 'disabled' : ''}
            aria-label="Move down">↓</button>
          <button class="ghost tiny" data-edit="${esc(p.id)}">${iconSvg('pencil')}Edit</button>
        </span>
      </div>
      <div class="prov-sub">${esc(sub)}</div>
    </div>`;
  }).join('');

  const sharedWrap = $('shared-provider-wrap');
  const sharedHost = $('shared-provider-list');
  if (sharedWrap) sharedWrap.hidden = shared.length === 0;
  if (sharedHost) {
    sharedHost.innerHTML = shared.map(p => {
      const st = status[providerStatusKey(p)] || {};
      const badge = providerBadge(p, st);
      const keyNote = p.key_source === 'saved' ? 'uses their key'
        : p.key_source === 'env' ? 'server key'
        : providerNeedsKey(p.kind) ? 'no key' : '';
      const sub = [`Shared by ${p.shared_by || 'another user'}`,
                   p.model || 'default model', keyNote]
        .filter(Boolean).join(' · ') + (p.base_url ? ' · ' + p.base_url : '');
      return `<div class="prov-row" data-id="${esc(p.id)}">
        <div class="prov-top">
          <span class="prov-name">${esc(providerLabel(p.kind))}</span>
          <span class="badge ${badge === 'ready' ? 'on' : ''}">${badge}</span>
        </div>
        <div class="prov-sub">${esc(sub)}</div>
      </div>`;
    }).join('');
  }
}

async function putProviders(list, msg) {
  const clean = list.map(p => {
    const out = { id: p.id || '', kind: p.kind, model: p.model || '',
                  base_url: p.base_url || '', enabled: p.enabled !== false,
                  shared: p.shared === true };
    if (p._newKey) out.api_key = p._newKey;
    if (p._clearKey) out.clear_key = true;
    return out;
  });
  await api('settings', { method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ providers: clean }) });
  await refresh();
  if ($('view-settings').classList.contains('active')) renderSettings({ preserve: true });
  if (msg) toast(msg);
}

async function moveProvider(id, delta) {
  const list = JSON.parse(JSON.stringify(state?.settings?.providers || []));
  const i = list.findIndex(p => p.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  try { await putProviders(list); } catch (err) { toast(err.message, true); }
}

async function toggleProvider(id, enabled) {
  const list = JSON.parse(JSON.stringify(state?.settings?.providers || []));
  const p = list.find(x => x.id === id);
  if (!p) return;
  p.enabled = enabled;
  try { await putProviders(list); } catch (err) { toast(err.message, true); renderProviders(); }
}

$('provider-list').addEventListener('click', (e) => {
  const edit = e.target.closest('[data-edit]');
  const up = e.target.closest('[data-up]');
  const dn = e.target.closest('[data-down]');
  if (edit) openProviderSheet(edit.dataset.edit);
  else if (up) moveProvider(up.dataset.up, -1);
  else if (dn) moveProvider(dn.dataset.down, 1);
});

$('provider-list').addEventListener('change', (e) => {
  const t = e.target.closest('[data-toggle]');
  if (t) toggleProvider(t.dataset.toggle, t.checked);
});

function updateProviderSheet() {
  const kind = $('prov-kind').value;
  const p = (state?.settings?.providers || []).find(x => x.id === providerEditId);
  const preset = PROVIDER_PRESETS[kind] || {};
  const needsKey = providerNeedsKey(kind);
  const acceptsKey = providerAcceptsKey(kind);
  // A saved key belongs to the old provider kind. Changing OpenAI -> OpenRouter
  // must not claim "leave blank to keep it"; the server intentionally drops it.
  const sameKind = !p || p.kind === kind;
  const savedKey = !!(p && p.has_key && sameKind);
  const envKey = !!(p && p.key_source === 'env' && sameKind);
  $('prov-base-wrap').hidden = kind === 'stub';
  $('prov-model-wrap').hidden = kind === 'stub';
  $('prov-key-wrap').hidden = !acceptsKey;
  $('btn-load-models').hidden = kind === 'stub';
  $('prov-share-wrap').hidden = kind === 'stub';
  $('prov-share-hint').hidden = kind === 'stub';
  $('prov-base').placeholder = preset.base || (kind === 'qwenplan'
    ? 'server default (DashScope)' : 'https://provider.example/v1');
  $('prov-key').placeholder = savedKey ? '•••••••• saved — leave blank to keep'
    : envKey ? 'using the server key — enter to override'
    : needsKey ? 'paste key' : 'optional for local servers';

  let keyHint = '';
  if (!acceptsKey) keyHint = '';
  else if (savedKey) keyHint = 'A key is saved on the server. Leave this blank to keep it, or paste a new key to replace it.';
  else if (envKey) keyHint = `This provider currently uses the server's ${providerEnvName(kind)} key. Paste a key to override it for your account.`;
  else if (kind === 'openrouter') keyHint = 'Create a key at openrouter.ai/keys. It is stored on this server and never sent back to the browser.';
  else if (kind === 'custom') keyHint = 'Optional: leave blank for a local server that does not require authentication.';
  else keyHint = 'Stored on this server and never sent back to the browser.';
  $('prov-key-hint').textContent = keyHint;

  $('prov-clear-wrap').hidden = !savedKey;
  if (kind === 'stub') {
    $('prov-model-hint').textContent = 'The offline placeholder is always available as a last resort.';
  } else if (providerModels.size) {
    $('prov-model-hint').textContent = `${providerModels.size} models loaded — type to filter or pick one.`;
  } else if (kind === 'openrouter') {
    $('prov-model-hint').textContent = 'Click Load to fetch OpenRouter\'s image-capable models, or paste an exact model ID.';
  } else if (kind === 'ollama') {
    $('prov-model-hint').textContent = 'Run ollama pull first; Load lists installed models.';
  } else if (kind === 'custom') {
    $('prov-model-hint').textContent = 'Use the exact model ID your endpoint expects.';
  } else {
    $('prov-model-hint').textContent = 'Load the model list or paste the provider\'s model ID.';
  }
}

function providerEnvName(kind) {
  return { gemini: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY', groq: 'GROQ_API_KEY',
           qwenplan: 'QWENPLAN_API_KEY', openrouter: 'OPENROUTER_API_KEY' }[kind] || 'environment';
}

function openProviderSheet(id = null, presetKind = null) {
  const p = id ? (state?.settings?.providers || []).find(x => x.id === id) : null;
  providerEditId = p ? p.id : null;
  providerModels = new Map();
  $('prov-model-options').innerHTML = '';
  const kind = p ? p.kind : (presetKind || 'openrouter');
  $('prov-kind').value = kind;
  $('prov-base').value = p ? (p.base_url || '') : (PROVIDER_PRESETS[kind]?.base || '');
  $('prov-model').value = p ? (p.model || '') : (PROVIDER_PRESETS[kind]?.model || '');
  $('prov-key').value = '';
  $('prov-enabled').checked = p ? p.enabled !== false : true;
  $('prov-share').checked = p ? p.shared === true : false;
  $('prov-clear-key').checked = false;
  $('btn-prov-delete').hidden = !p;
  $('prov-sheet-title').textContent = p ? 'Edit provider' : 'Add provider';
  $('btn-prov-save').innerHTML = iconSvg('check') + (p ? 'Save changes' : 'Add provider');
  updateProviderSheet();
  $('provider-sheet').hidden = false;
}

function closeProviderSheet() {
  $('provider-sheet').hidden = true;
  $('prov-key').value = '';
  providerEditId = null;
  providerModels = new Map();
  $('prov-model-options').innerHTML = '';
}

$('btn-add-provider')?.addEventListener('click', () => openProviderSheet(null, 'openrouter'));
$('btn-setup-openrouter')?.addEventListener('click', () => openProviderSheet(null, 'openrouter'));
$('btn-prov-cancel')?.addEventListener('click', closeProviderSheet);
$('provider-sheet')?.addEventListener('click', (e) => {
  backdropTapCloses(e, 'provider-sheet', closeProviderSheet);
});

$('prov-kind')?.addEventListener('change', () => {
  const kind = $('prov-kind').value;
  const preset = PROVIDER_PRESETS[kind] || {};
  $('prov-base').value = preset.base || '';
  $('prov-model').value = preset.model || '';
  providerModels = new Map();
  $('prov-model-options').innerHTML = '';
  updateProviderSheet();
});

$('prov-model')?.addEventListener('input', () => {
  const m = providerModels.get($('prov-model').value.trim());
  if (m) $('prov-model-hint').textContent = modelLabel(m);
});

$('btn-load-models')?.addEventListener('click', async () => {
  const btn = $('btn-load-models');
  const kind = $('prov-kind').value;
  const base = $('prov-base').value.trim();
  const key = $('prov-key').value.trim();
  // Keep the icon markup: textContent would drop the <svg> and only restore
  // the words when the request finishes.
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = 'Loading…';
  try {
    const res = await api('provider/models', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, base_url: base || undefined,
                             api_key: key || undefined,
                             provider_id: providerEditId || undefined }),
    });
    const models = res.models || [];
    providerModels = new Map(models.map(m => [m.id, m]));
    $('prov-model-options').innerHTML = models.map(m => {
      const price = priceLabel(m.pricing);
      return `<option value="${esc(m.id)}" label="${esc((m.name || m.id) + (price ? ' — ' + price : ''))}"></option>`;
    }).join('');
    $('prov-model-hint').textContent = models.length
      ? `${models.length} models loaded — type to filter or pick one.`
      : 'This provider returned no models — paste a model ID instead.';
  } catch (err) {
    $('prov-model-hint').textContent = 'Could not load models — you can still paste an ID.';
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = old;
  }
});

guardClick('btn-prov-save', async () => {
  const kind = $('prov-kind').value;
  const base = $('prov-base').value.trim();
  const model = $('prov-model').value.trim();
  const key = providerAcceptsKey(kind) ? $('prov-key').value.trim() : '';
  const enabled = $('prov-enabled').checked;
  const clearKey = providerAcceptsKey(kind) &&
    !$('prov-clear-wrap').hidden && $('prov-clear-key').checked;
  const shared = kind !== 'stub' && $('prov-share').checked;
  if (!kind) { toast('Choose a provider type', true); return; }
  const prevProvider = providerEditId
    ? (state?.settings?.providers || []).find(p => p.id === providerEditId) : null;
  const previouslyShared = !!(prevProvider && prevProvider.shared &&
    prevProvider.kind === kind);
  if (shared && !previouslyShared) {
    const ok = confirm('Share this AI connection with everyone on this server?\n\n' +
      'Anyone signed in can use it as a fallback, and it will spend your provider quota. ' +
      'You can stop sharing at any time.');
    if (!ok) return;
  }
  if (base && !/^https?:\/\/\S+$/i.test(base)) {
    toast('Base URL must start with http:// or https://', true); return;
  }
  if (kind === 'custom' && (!base || !model)) {
    toast('Custom endpoints need a base URL and a model', true); return;
  }
  if (kind === 'openrouter' && !model) {
    toast('Choose a model (or click Load)', true); return;
  }
  const list = JSON.parse(JSON.stringify(state?.settings?.providers || []));
  let entry;
  if (providerEditId) {
    const idx = list.findIndex(p => p.id === providerEditId);
    if (idx < 0) { toast('That provider no longer exists', true); closeProviderSheet(); return; }
    entry = list[idx];
    entry.kind = kind; entry.model = model; entry.base_url = base;
    entry.enabled = enabled; entry.shared = shared;
  } else {
    entry = { id: '', kind, model, base_url: base, enabled, shared };
    list.push(entry);
  }
  if (key) entry._newKey = key;
  if (clearKey && !key) entry._clearKey = true;
  try {
    await putProviders(list, 'Provider saved');
    closeProviderSheet();
  } catch (err) { toast(err.message, true); }
});

$('btn-prov-delete')?.addEventListener('click', async () => {
  if (!providerEditId) return;
  const label = providerLabel((state?.settings?.providers || [])
    .find(p => p.id === providerEditId)?.kind);
  if (!confirm(`Remove ${label}?`)) return;
  const list = (state?.settings?.providers || []).filter(p => p.id !== providerEditId);
  try {
    await putProviders(list, 'Provider removed');
    closeProviderSheet();
  } catch (err) { toast(err.message, true); }
});

$('btn-save').addEventListener('click', async () => {
  const imp = U.imperial;
  const gap = Math.round(Number($('s-gap') ? $('s-gap').value : 30));
  if (!(gap >= 5 && gap <= 120)) {
    toast('Grouping window must be 5–120 minutes', true);
    return;
  }
  // A typed calorie target is a manual pin; an empty box means auto. Clearing
  // a previously pinned target must actively release it, but an already-auto
  // box must leave the stored adaptive target alone.
  const wasManual = !!state?.settings?.calorie_target_locked;
  const typedTarget = $('s-target').value.trim();
  // Convert display-unit inputs back to canonical metric before sending.
  const height_cm = imp
    ? U.heightToCm($('s-height-ft').value, $('s-height-in').value)
    : Number($('s-height-cm').value);
  const rateShown = Number($('s-rate').value);
  const payload = {
    units: $('s-units').value,
    sex: $('s-sex').value,
    age: Number($('s-age').value),
    height_cm: Math.round(height_cm),
    activity_factor: Number($('s-activity').value) || 1.35,
    weekly_rate_kg: +(imp ? U.lbToKg(rateShown) : rateShown).toFixed(3),
    protein_g_per_kg: Number(U.proteinFromDisplay($('s-protein').value).toFixed(3)),
    fat_calorie_pct: Number($('s-fatpct').value),
    auto_adapt: $('s-autoadapt').checked,
    calibrate_estimates: $('s-calibrate').checked,
    jev_crosscheck: $('s-jev').checked === true,
    time_format: $('s-timefmt') ? $('s-timefmt').value : undefined,
    meal_gap_minutes: gap,
    photo_retention_months: Number($('s-photo-retention').value),
  };
  if (typedTarget) {
    const tgt = Number(typedTarget);
    if (!(Number.isFinite(tgt) && tgt >= 1000 && tgt <= 8000)) {
      toast('Calorie target must be between 1,000 and 8,000 kcal', true);
      return;
    }
    payload.calorie_target = Math.round(tgt);
    payload.calorie_target_locked = true;
    payload.auto_adapt = false;
  } else if (wasManual) {
    payload.calorie_target = null;
    payload.calorie_target_locked = false;
    payload.auto_adapt = true;
  }
  try {
    await api('settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    // Releasing a manual pin should take effect now, not at the next weigh-in.
    if (!typedTarget && wasManual) {
      try {
        await api('adapt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      } catch (_) { /* the next state render shows the formula target */ }
    }
    toast('Saved');
    await refresh();
    renderSettings();   // re-render so fields reflect any unit change immediately
  } catch (err) { toast(err.message, true); }
});

// Switching units converts the fields already on screen (not the saved ones)
// so unsaved edits survive. Do not re-render the whole form: that used to
// reset age and every other unsaved input to its stored value.
$('s-units').addEventListener('change', () => {
  const imp = $('s-units').value === 'imperial';
  const wasImp = U.imperial;
  if (imp === wasImp) return;
  let cm;
  if (wasImp) cm = U.heightToCm($('s-height-ft').value, $('s-height-in').value);
  else cm = Number($('s-height-cm').value) || 0;
  state.settings.units = imp ? 'imperial' : 'metric';

  if (imp) {
    const totalIn = Math.round(cm / CM_PER_IN);
    $('s-height-ft').value = Math.floor(totalIn / 12);
    $('s-height-in').value = totalIn % 12;
  } else {
    $('s-height-cm').value = Math.round(cm);
  }
  $('height-metric-field').hidden = imp;
  $('height-imperial-field').hidden = !imp;

  const rateShown = Number($('s-rate').value);
  const rateKg = wasImp ? U.lbToKg(rateShown) : rateShown;
  $('s-rate').value = imp ? +(U.kgToLb(rateKg)).toFixed(1) : +rateKg.toFixed(2);
  $('s-rate-label').firstChild.textContent = imp ? 'Weekly change (lb)' : 'Weekly change (kg)';
  $('s-rate').step = imp ? '0.2' : '0.05';
  $('s-rate').min = imp ? '-3.3' : '-1.5';
  $('s-rate').max = imp ? '2.2' : '1';

  const proteinShown = Number($('s-protein').value);
  const proteinKg = wasImp ? proteinShown * LB_PER_KG : proteinShown;
  $('s-protein').value = imp ? +(proteinKg / LB_PER_KG).toFixed(2) : +proteinKg.toFixed(2);
  $('s-protein').step = imp ? '0.02' : '0.1';
  $('s-protein').min = imp ? '0.36' : '0.8';
  $('s-protein').max = imp ? '1.36' : '3';
  if ($('s-protein-label')) {
    $('s-protein-label').textContent = imp ? 'Protein (g per lb)' : 'Protein (g per kg)';
  }
  syncWeightDock();
});

// Typing in the calorie target switches the field to manual; clearing it
// returns to auto. This is local UI state until Save persists it.
$('s-target').addEventListener('input', () => {
  const input = $('s-target');
  const typed = input.value.trim() !== '';
  const td = state?.target_detail || {};
  const fixed = !typed && state?.settings?.auto_adapt === false
    && !state?.settings?.calorie_target_locked;
  const autoTarget = td.auto_target != null ? td.auto_target
    : (td.target != null ? td.target : (state?.targets || {}).calories);
  const activeTarget = td.target != null ? td.target : autoTarget;
  const autoLines = (td.auto_lines || td.lines || []).join('\n');
  input.placeholder = typed ? ''
    : (fixed ? (activeTarget != null ? fmt(activeTarget) : 'auto')
             : (autoTarget != null ? fmt(autoTarget) : 'auto'));
  input.classList.toggle('ghost', !typed);
  $('btn-unlock').textContent = typed ? 'manual' : fixed ? 'fixed' : 'auto';
  $('btn-unlock').title = typed
    ? 'Switch back to the automatic target'
    : fixed ? 'Pin this fixed target as manual'
    : 'Pin the automatic target as manual';
  $('s-autoadapt').disabled = typed;
  if (typed) {
    $('s-autoadapt').checked = false;
    $('s-target-hint').textContent =
      'Manual target — automatic adjustments will be paused when you save.';
    $('s-target-hint').hidden = false;
    setTargetCalc([]);
  } else {
    $('s-autoadapt').checked = !fixed;
    const hint = fixed ? td.hint : (td.auto_hint || td.hint);
    $('s-target-hint').textContent = hint || '';
    $('s-target-hint').hidden = !hint;
    input.title = fixed ? (td.lines || []).join('\n') : autoLines;
    if ($('s-target-label')) $('s-target-label').title = input.title;
    setTargetCalc(fixed ? td.lines : (td.auto_lines || td.lines));
  }
});

// "auto" / "manual" button: pin the current auto target as a manual number, or
// clear the pin and let the adaptive engine recalculate.
$('btn-unlock').addEventListener('click', async () => {
  const s = state.settings || {};
  const manualNow = $('btn-unlock').textContent.trim() === 'manual';
  const current = state.target_detail || {};
  const fallback = current.target || (state.targets && state.targets.calories) || 2200;
  try {
    if (manualNow) {
      await api('settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ calorie_target_locked: false, calorie_target: null,
                               auto_adapt: true }),
      });
      // Recalculate now rather than waiting for the next weigh-in.
      try {
        await api('adapt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      } catch (_) { /* the next state render shows the formula target */ }
      toast('Target set to auto');
    } else {
      await api('settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ calorie_target_locked: true,
                               calorie_target: s.calorie_target || fallback,
                               auto_adapt: false }),
      });
      toast('Target set to manual');
    }
    await refresh();
    if ($('view-settings').classList.contains('active')) {
      renderSettings({ preserve: true, skip: ['s-target', 's-autoadapt'] });
    }
  } catch (err) { toast(err.message, true); }
});

$('btn-test').addEventListener('click', async () => {
  const out = $('test-out');
  out.hidden = false;
  out.textContent = 'Testing…';
  try {
    const res = await api('test-provider', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const results = res.results || [];
    const label = (r) => `${providerLabel(r.kind)} (${r.model})` +
      (r.shared_by ? ` · shared by ${r.shared_by}` : '');
    out.textContent = results.length
      ? results.map(r => r.ok ? `✓ ${label(r)} — ${r.ms}ms`
                              : `✗ ${label(r)} — ${r.error}`).join('\n')
      : 'No remote providers to test. Add one first.';
  } catch (err) { out.textContent = err.message; }
});

// -------------------------------------------------------------------- refresh
let refreshSeq = 0;
async function refresh() {
  const seq = ++refreshSeq;
  try {
    const next = await api('state' + (viewDate ? '?date=' + encodeURIComponent(viewDate) : ''));
    // A slower earlier request must not overwrite the state a newer one just
    // rendered (e.g. rapid day navigation or save-then-refresh).
    if (seq !== refreshSeq) return;
    state = next;
    renderToday(state);
    syncWeightDock();
    if ($('view-settings').classList.contains('active')) renderSettings({ preserve: true });
  } catch (err) {
    if (seq === refreshSeq) toast(err.message, true);
  }
}

window.addEventListener('resize', () => {
  if ($('view-trend').classList.contains('active')) loadTrend();
});

refresh();

// One-shot SW install: register only when nothing exists yet. A page reload
// re-registers the same script, which can leave Chrome's headless SW with a
// wedged fetch dispatcher (observed: every POST hangs forever).
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistration().then((reg) => {
    const opts = { updateViaCache: 'none' };
    if (!reg) { navigator.serviceWorker.register('/sw.js', opts).catch(() => {}); return; }
    // Force an update check even when the page itself came from the HTTP/SW
    // cache: hard-refresh does not necessarily re-fetch the worker script.
    reg.update().catch(() => {});
    // If an update is pending or the controlling worker predates this build,
    // drop it and register fresh — a half-dead worker wedges all fetches.
    if (reg.waiting || reg.installing) {
      reg.unregister().then(() => navigator.serviceWorker.register('/sw.js', opts)).catch(() => {});
    }
  });
}
