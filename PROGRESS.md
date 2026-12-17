# FoodLogger / MacroLog progress

## Active deployment

- **Public URL:** https://foodlogger.theschochs.com — use this; `macrolog.theschochs.com` is not the app.
- **LXC:** `root@10.20.10.33`, hostname `foodlogger`.
- **App:** `/opt/macrolog`, systemd service `macrolog`, data in `/opt/macrolog/data`.
- **Live version:** 1.0.7, commit `b7a49a6`, released 2026-12-17T14:46:00Z, source `release`.
- **Deploy:** build a tar excluding `.git`, `data/`, `.env`, `__pycache__`, `*.pyc`, `._*`; scp to `/root`; stop `macrolog`; extract over `/opt/macrolog`; `chown -R macrolog:macrolog /opt/macrolog`; `chmod 700 /opt/macrolog/data`; remove `__pycache__`; start `macrolog`.
- **Tagged release:** `deploy/release.sh <tag>` rsyncs code in place and preserves `data/`, `.env`, `.venv`, and `tls/`; rsync was installed on the LXC on 2026-12-17.
- **Never overwrite:** `/opt/macrolog/.env` or `/opt/macrolog/data/`.
- **Pre-deploy backups:** `/root/macrolog-code-backup-20261031-042905.tgz` and `...-044305.tgz`, `...-125125.tgz`, `...-125725.tgz`, `...-131349.tgz`, `...-152504.tgz`, `...-153841.tgz` (code only). Latest deploys (2026-11-02): code `/root/macrolog-code-backup-20261102-122610.tgz`, DB `/root/macrolog-db-backup-20261102-122610.sqlite`; second deploy code `/root/macrolog-code-backup-20261102-123538.tgz`, DB `/root/macrolog-db-backup-20261102-123538.sqlite`, photos `/root/macrolog-photos-backup-20261102-123538.tgz` (115 MB, pre-shrink originals). Latest deploy (2026-12-17): code `/root/macrolog-code-backup-20261217-144536.tgz`, DB `/root/macrolog-db-backup-20261217-144536.sqlite`.
- **Known pre-existing warning:** systemd ignores a malformed `GEMINI…KEY=` line in `/opt/macrolog/.env`; `.env` was left untouched.

## Current state

- Apple Health: Settings also has a **Set up Apple Health** guide sheet with exact Shortcut steps, endpoint/ack URLs, sample-date warning, and a Copy Steps button.
- Apple Health: a revocable, read-only per-user token (`health_token_hash`, SHA-256) feeds `/health/day`; an iOS Shortcut can write daily food totals, weight, body fat, and exercise to HealthKit. `health_exports` tracks requested vs confirmed days; `/health/pending` backfills every unconfirmed day and `/health/ack` confirms after a successful Health write. Settings shows last confirmed date, pending count, and duplicate/requested warnings. Docs in `docs/APPLE_HEALTH.md`.
- Adaptive targets now wait for 14 days / 8 weigh-ins / 10 logged-intake days, hold on incomplete intake, use a robust Theil-Sen trend, adjust weekly with 60% smoothing and a 150 kcal cap, and never go below BMR. `calorie_target_locked` is a true freeze.
- Nick's target was restored to 1955 kcal and locked on 2026-10-31 after a single heavy weigh-in dragged it to 1241.
- Providers are per-user. Users can mark an individual provider **shared with everyone**; shared connections are fallbacks after a user's own chain, are read-only to recipients, and only the owner can edit/unshare them.
- OpenRouter is a first-class provider with URL + key + live image-capable model picker.
- DeepSeek direct (`custom`, base `https://api.deepseek.com`, model `deepseek-flash`) works with images. FoodLogger auto-sets `reasoning_effort: none` for DeepSeek direct and OpenRouter DeepSeek models; without it, hidden reasoning consumed the 1500-token budget, returned empty content, and the app fell back to the stub.
- Rescan is available in every edit path for photo-backed meals (the today-row edit action previously dropped the saved photo list).
- A saved meal can be copied to today via **Copy to today**; the server duplicates the meal and its photos, leaving the original untouched. Food items can be re-logged from **Frequently logged** in Add meal.
- **Frequently logged** folds estimator wording to a generic food before counting (`Steel cut oatmeal (66g, cooked)` + `cooked steel cut oats` -> `Steel cut oats`; brand/weight/fat wording no longer splits the count), ranks by uses then recency, and shows `×N`. The generic name is the chip label; the specific brand/fat/variant wording rides in a per-item `detail` line (new `meal_items.detail` column, shown in review and on expanded meal rows). The vision prompts now ask for a generic `name` + specific `detail` so new scans do not drift.
- Add-meal chips request 12 entries (was 10) so a breakfast with five staples plus supplements still fits one screen.
- Review sheet now spells out the two-level name: **General description** (the food name used for suggestion grouping) and **Specific description** directly below it (brand, fat level, notes). The record-level field is labelled **Food description** (a group is the meal; each row is one food), so it is not confused with the component labels.
- **Meal groups are the add target** (2026-11-03, commit `45d50b4`): every Today group header has **+ Add food**. The Add sheet opens scoped to that sitting ("Joins Lunch at 2:12 PM") and the estimate saves as another food in it, pinned to the sitting's start time, instead of creating a separate meal. Review has **Save & add another food**, which saves the current food and reopens the scoped Add sheet, so a per-component photo + label workflow stays in one flow. Scoped Manual and quick-food paths join the same sitting. Counts now read "N foods" (records in the sitting) and "N items" (components within a food), with singular fixed; editing says **Save changes** and a scoped save names the sitting.
- **Food-log regrouping** (2026-11-06, commit `f33b8a4`): meal *categories* are gone — no Breakfast/Lunch/Dinner/Snack inference and no Meal dropdown in Review or Manual. Foods are still clustered by time proximity, now 30 minutes by default and user-configurable (Settings → Food log, 5–120 min). Group headers show the start hour ("12 PM"; 24h "13:00"), food count and kcal, with **Add food** and a new **Copy** action that duplicates the whole group to another day (same clock times, components and photos). Rows keep exact times. `kind` stays in the DB and Apple Health as legacy metadata only. Service worker `macrolog-shell-v30`.
- Sheet grab handles are now functional: drag down past ~80px or tap the handle to dismiss, with the same cleanup path as Cancel (photo trays, provider drafts, review state). The hit target is the full sheet width (18px tall) instead of a 38x4px bar.
- Photo storage: new photos are downscaled in place to a 1600px long edge on save (the model reads 1024px; rescan quality unchanged). Per-user **Settings → Data → Keep meal photos** retention (default 12 months, 0 = forever) removes expired photos while keeping meal totals. A 6-hour sweep removes `tmp-*` uploads and applies retention; `python3 server.py --maintain-photos [--dry-run]` is the one-shot cleanup. `DELETE_meal` now removes every file in a multi-photo JSON list. 2026-11-02 one-time cleanup: 120 MB / 83 files -> 13.3 MB / 42 files (7 temp + 34 orphans removed; 42 referenced photos shrunk 116.6 -> 13.3 MB).
- **GitHub repo is public** (2026-11-02): MIT, description + topics set, issues enabled. `main` is clean of the personal OIDC example hostname and fake `sk-` fixtures (those remain in older commit history only). `.github/workflows/tests.yml` runs the unit/API/auth suites; the badge is passing. `origin` is now SSH (`git@github.com:nschoch/macrolog.git`) because the `gh` OAuth token lacks the `workflow` scope; SSH pushes work.
- README now leads with a **vibe-coded, homelab-first** disclaimer: built largely with AI assistance, not security-audited, intended for a trusted LAN/VPN/tailnet rather than public internet exposure; OIDC/HTTPS do not make public exposure supported. Tagline says "Self-hosted, homelab-first"; SECURITY.md and deploy/Caddyfile.snippet carry the same scope.
- Buttons use a small inline SVG icon set: camera/photo on photo actions, pencil on edit/manual, refresh on rescan, copy on duplicate, trash on remove, plus on add, check on save.
- `Settings → Data` shows a build timestamp from the app.js asset token.
- Service worker cache is `macrolog-shell-v35`, with forced update checks.
- **iOS white-screen-on-launch work (2026-11-06, uncommitted)**: the shell now paints `#0f1115` from an inline `<style>` in the HTML head (plus `color-scheme: dark` and a 10 ms `ml-first-frame` animation that forces a compositor commit), `/app.js` is preloaded in the head, `.topbar` carries the `-webkit-backdrop-filter` prefix, and iOS gets 13 `apple-touch-startup-image` launch images (`static/splash/`, generated by `tools/make_splash.py`, squircle-masked icon on flat dark, 64-colour quantised, 664 KB total). Measured with a throttled headless-Chrome cold start (400 ms RTT, 1.6 Mbps): first paint 1968 -> 1136 ms; warm/returning launch unchanged at ~24 ms. **Root cause of the on-device white frame is not proven** — no iOS Simulator runtime is installed on this Mac, so iOS launch-screen and frame-commit behaviour could not be reproduced here. `tests/icons_test.py` now guards the inline first-frame rule, the preload, and every launch-image size/media pair (62 checks).
- **OIDC login race fixed** (2026-11-02): the PWA could fire `/auth/login` more than once before the first callback; the second write replaced the single `macrolog_oidc_state` cookie, so the first callback returned `invalid or expired state (possible CSRF)`. The cookie now carries up to 6 in-flight states, the callback consumes only its own state, and a callback is accepted only if its state is in that cookie (closing audit H3's no-cookie login-CSRF hole). Public-client mode seals state with the persisted session key instead of the in-memory map; `app.js` starts only one login redirect per page load. Regression: `tests/auth_race_test.py` (7 checks) and updated `tests/auth_state_test.py` (10 checks), both in CI.
- **Home-screen icon** (2026-11-02): neon green macro gauge with a recrafted four-tine fork and protein/carb/fat beads. `static/icon.svg` is the rounded browser-tab version; iOS gets an opaque `static/icon-180.png` via `<link rel="apple-touch-icon">` (iOS ignores SVG/manifest icons for shortcuts); the manifest ships 192/512 `any` PNGs plus a 512 maskable. `tests/icons_test.py` (also in CI) checks the links, sizes, opacity, and service-worker version. Generator lives outside the repo at `icon-work/build_icons.py`.
- **Copy-to-day Today/Tomorrow pills** (2026-11-12): the segmented control only wrote `#copy-date` and never showed a selected state, so it read as a dead control — worst when the sheet already defaulted to today (source was a past day), where tapping "Today" was a genuine no-op. `syncCopyQuick()` now drives `.on` + `aria-pressed` from the date field (quick taps and manual picks alike), disables the pill for the day being viewed (self-copy is refused server-side), and recomputes today/tomorrow on each tap so it stays correct across midnight. `static/index.html` gained `role="group"`/`aria-pressed`; `.seg button:disabled` styling added. No server/API change; service worker `macrolog-shell-v31`. Browser suite: 146 checks, 0 fail, no JS errors, including 6 new pill checks (default selection, source-day pill disabled, tomorrow selection, manual-pick clears selection, past-day source opens with Today selected, cancel closes).
- **Review sheet Save bar pinned** (2026-11-12): the estimate review sheet is now `.sheet-review` (flex column, `overflow:hidden`) with the body in `#review-scroll`; the Cancel / Add-to-log row (`.review-actions`) sits outside the scroll area so it is visible without scrolling a long component list. Opening the sheet resets the body scroll (was inherited from the previous review). Applies to add-to-log, save-changes, scoped "Add to <sitting>" and the rescan path alike. `static/app.css` + `static/app.js` + `static/index.html`; no server/API change. Browser suite: **150 checks, 0 fail**, 4 new pinned-bar checks (body scrollable, bar in viewport on open, button outside the scroll body, bar stationary while the body scrolls). Screenshot: `foodlog-review-save-bar.png`.

## Security audit (2026-11-02): batches 1+2 deployed and pushed

- Full report: `AUDIT-2026-11-02.md` (workspace root, deliberately NOT in the public repo).
- **Deployed 2026-11-02 22:07 UTC** to the `foodlogger` LXC and **pushed** to `origin/main` as `fddbd25..d1b5b3e` (8 commits: `f614ade`, `c4dc374`, `f54522f`, `4062da9`, `964cb6f`, `ce11bc2`, `b9e5440`, `d1b5b3e`). CI run `41534571288` **success** (Python 3.12 + Pillow 12.3.0 + cryptography 50.0.2, so the RS256/AES-GCM login path is exercised for the first time).
- Pre-deploy backups: `/root/macrolog-code-backup-20261102-220715.tgz` (309K), `/root/macrolog-db-backup-20261102-220715.sqlite` (124K), `/root/macrolog-photos-backup-20261102-220715.tgz` (13M). Release archive: `/root/macrolog-deploy-20261102.tgz`.
- Verification after deploy:
  - Service active on Python 3.13.5, 0 errors/tracebacks in the journal; `.env` byte-identical (sha `3beeed6d…`, 942 bytes, mtime untouched).
  - Data intact: 72 meals, 97 items, 2 users, 28 weights, 30 estimates, 36 meals with photos, 42 photo files, 14M data dir.
  - `data/session.key` created 0600 by the service. **Everyone is signed out once** (new session key).
  - Public: `/healthz` 200, `/api/state` 401, `/health/day` 401, `/auth/login` 302 → Pocket ID (PKCE + state + nonce intact).
  - CSP + `X-Content-Type-Options` + `X-Frame-Options: DENY` + `Referrer-Policy` present on HTML, assets and API 401s. `sw.js` = `macrolog-shell-v24`; `/app.js` contains `guardClick`.
  - Independent upgrade test before deploy: a pre-audit DB with saved photos served state/photo/rescan/`--maintain-photos` correctly under the new code.
  - Local suites before deploying: foods 34, providers 53, adaptive 8, jev 21, schema 10, photos 7/11 (with Pillow), auth_state 7/7, auth 51, api 192, browser 117 (0 FAIL). Repeated by a second reviewer agent, which also confirmed the env-key exfiltration is closed at the HTTP layer (capture server received no `Authorization`).
- Host key note: this Mac had no pinned key for `10.20.10.33`, so it was trusted on first use for the session (`ssh-keyscan` … ED25519 `SHA256:mSR9zuNx6KHpFnup6zfwrbZw/hsZ8BAQ3zI4dQKXPNE`, ECDSA `SHA256:3uXPHl/tnaIPO/sb2u2Gwegs0ly0Pp6Et/poex5qO4k`). Verify against the LXC console if you want it authoritative, and pin it in `~/.ssh/known_hosts` (the sandbox could not write there).
- Fixed in this batch: C1, C2 (+redirect replay), H1, H2, H4, H5, H6, H3's JSON/Sec-Fetch/Origin half, M4–M7, M10–M15, allowlist recheck per request, price-of-proxy nits (photo cache headers, static prefix, history clamp, model NaN, client-TZ for exercise/body-fat, server-managed settings keys, `.gitignore`, env-var docs, Jev disclosure).
- Deliberately relaxed at review: `/health/ack` accepts any content type (Bearer-authenticated, so no CSRF exposure; avoids breaking an existing iOS Shortcut).
- Still open (batch 3, unchanged): M1 SSRF to LAN + upstream error-body readback, M2 shared-provider recipient opt-in, M3 server-side session revocation, M8 calibration no-op with items, M9 decompression-bomb cap, M16–M20, and the rest of the Low list.
- Login-CSRF half of H3 fixed on 2026-11-02 (strict state cookie, multiple in-flight states); see Current state.

## Last verification (2026-11-02)

- API: 163 passed (fresh DB, stub provider)
- Photo lifecycle: 11 passed on the LXC with Pillow (7 locally with Pillow absent, downscale skipped)
- Food-name folding: 34 passed (`tests/foods_test.py`)
- Auth / cross-user sharing: 33 passed
- Provider unit: 46 passed
- Adaptive safety: 8 passed
- Schema: 10 passed (incl. `meal_items.detail` migration)
- Auth state: 4/4
- Headless Chrome: full suite green, no JS errors (before and after the sheet changes)
- Quick-log UI check (fresh DB seeded with the bowl's real wording): chips were `Steel cut oats ×5 · Berries ×5 · Greek yogurt ×5 · Cottage cheese ×4 · Psyllium husks ×4`; tapping Greek yogurt opened one review row named `Greek yogurt`, detail `Chobani nonfat`, portion `134 g`. Screenshots: `quick-foods-generic.png`, `two-level-description.png`.
- Sheet UI check: review labels `General description` / `Specific description` with the generic/detail values; meal field reads `Meal description`; tap closes; a 140px drag closes; a 40px drag springs back. Screenshot: `two-level-description.png`.
- GitHub public-prep commit `5ab9cae` and the README scope commit `fddbd25` (docs/CI/tests/comments only; no runtime change) are on `origin/main`. GitHub Actions runs `41521949223` attempt 2 and `41523794786` attempt 2 are **success**; badge `passing`; unauthenticated API confirms `private: false`, visibility `public`, topics set. The docs-only run reports a benign Node 20 action deprecation annotation (actions/checkout@v4, setup-python@v5); it does not affect the result.
- **Deployed 2026-11-02** from commits `d800026` and `6af3d42` (both pushed to `origin/main`; the LXC runtime is functionally identical to `5ab9cae`). Service `macrolog` active; `meal_items.detail` migrated on the live DB (71 meals / 96 items unchanged); `.env` untouched (942 bytes, mtime 2026-10-30 14:54:52). Live grouping probe: `Steel cut oats ×4`, `Berries ×4`, `Greek yogurt ×4` (`Chobani nonfat`), `Cottage cheese ×4` (`Nancy's organic probiotic`), `Psyllium husks ×4`, plus the other daily staples; the bowl's components are now all in the live top 12. Public `/sw.js` is `macrolog-shell-v23`; `/app.js` contains `SHEET_CLOSERS`, `General description`, and `s-photo-retention`; `/app.css` contains the new grab-handle hit area; `/api/state` still 401 (OIDC intact).
- Post-shrink audit: 42 referenced photos, 42 files on disk, 13.3 MB, no missing/corrupt files, max dimension 1600. DB 124 KB. Disk 6.1 GB free (the 115 MB pre-shrink photo backup is still in `/root`; remove it once satisfied).
- Deployed to foodlogger LXC and verified through Caddy:
  - `/app.js` contains `btn-add-provider` and `shared-provider-wrap`, no `provDraft`.
  - `/sw.js` is `macrolog-shell-v23`.
  - `/api/state` still returns 401 without a session (OIDC intact).
  - DeepSeek two-photo estimate via the app provider path: valid JSON in ~2.4s, `custom`/`deepseek-flash`, no stub fallback.
  - Rescan opens from today's row Edit action for a photo-backed meal; Copy to today creates exactly one independent duplicate.
  - `/app.css` and `/app.js` contain the inline icon set; live assets verified through Caddy.
  - Adaptive loop deployed: 14 days / 8 weigh-ins / 10 logged days, 60% smoothing, weekly max 150 kcal, BMR floor, true target lock. Nick's target set to 1955 and locked (live DB verified target 1955, locked True, auto False).
  - Apple Health endpoint deployed: `/health/day` returns 401 without a bearer token; a temporary token returned 200 with totals/meals/weight and was then cleared. `/app.js` and `/app.css` contain the Apple Health UI.
  - Backfill tracking deployed: `health_exports` table created; live probe confirmed `/health/pending` 200, repeated `/health/day` flags `already_requested`, `/health/ack` confirms, and probe token/rows were removed. `/health/pending` returns 401 without a token.
  - Icon build deployed on 2026-11-02 22:17 UTC from commit `5a4e3e0`; pre-deploy backups `/root/macrolog-code-backup-20261102-1417.tgz` and `/root/macrolog-db-backup-20261102-1417.sqlite`, release archive `/root/macrolog-deploy-icons-20261102-1417.tgz`. Service active with only the known `GEMINI…KEY` warning; `.env` unchanged (942 bytes, mtime 2026-10-30 14:54:52). Public `icon-180.png` is 200 `image/png`, 23,887 bytes, sha256 `31ea149e…` matching local; 192/512/maskable and SVG are 200 with correct types; `/api/state` still 401 and `/healthz` 200. Live shell has the `apple-touch-icon` link and `/app.css`; `/sw.js` was `macrolog-shell-v25` at icon deploy; CI run `41535968162` is **success**. **iPhone shortcut must be removed and re-added** to pick up the new icon (iOS caches home-screen icons per install).
  - Login-race fix deployed on 2026-11-02 22:25 UTC from commit `e20520d`; pre-deploy backups `/root/macrolog-code-backup-20261102-1425.tgz` and `/root/macrolog-db-backup-20261102-1425.sqlite`, release archive `/root/macrolog-deploy-auth-20261102-1425.tgz`. Service active; `.env` unchanged. Local: auth_state 10/10, auth_race 7/7, auth 51/51, icons 18/18; CI run `41537184524` **success** (includes the new race test). Live: `/auth/login` 302 and sets `macrolog_oidc_state`; two sequential logins produce a cookie with 2 states (371 chars, cap 6); `/sw.js` is `macrolog-shell-v26`; `/app.js` contains `loginRedirectStarted`; `/api/state` 401; `/healthz` 200. The pre-fix journal showed two `/auth/login` at 22:18:43/44 followed by callback 400 `possible CSRF`; a 22:21:10 retry already succeeded 302.

## Group-as-meal add flow (2026-11-03): deployed

- Commit `45d50b4` "Make meal groups the add target" is pushed to `origin/main`; CI run `41729470792` is **success**.
- Deployed to the `foodlogger` LXC on 2026-11-03 22:17 UTC from `/root/macrolog-deploy-groupadd-20261103.tgz` (494K, sha256 `f7373d04…`).
- Pre-deploy backups (all present and checked): code `/root/macrolog-code-backup-20261103-221739.tgz` (496K), DB `/root/macrolog-db-backup-20261103-221739.sqlite` (136K, `quick_check ok`), photos `/root/macrolog-photos-backup-20261103-221739.tgz` (16M).
- Verification: service active (PID 5997, no tracebacks, only the known `GEMINI…KEY` environment warning); `.env` unchanged (sha `3beeed6d…`, 942 bytes, mtime 2026-10-30 14:54:52); data intact (85 meals / 112 items / 2 users, `quick_check ok`); local `/healthz` 200. Public `/healthz` 200, `/api/state` 401, `/health/day` 401, `/auth/login` 302 to Pocket ID, `/` 302 to `/auth/login`; `/sw.js` is `macrolog-shell-v27`; public `/app.js` contains `data-add-food` and `save-another`, `/app.css` contains `group-add`, deployed `index.html` contains `add-sheet-title` / `Food description` / `scope-banner`; CSP, nosniff, DENY, and Referrer-Policy present.
- Local suites before deploy: API 192; foods 34; providers 53; adaptive 8; jev 21; schema 10; photos 11 (with Pillow); auth_state 10; icons 18; full headless browser suite green (new group-add, save-and-add-another, singular-count checks; 0 JS errors).
- Ops note: `curl` is not installed on the LXC; health checks there use `python3 -c` / `urllib`. The deploy tar produces benign macOS `LIBARCHIVE.xattr.com.apple.provenance` warnings on extraction.
- iPhone/PWA clients pick this up on the next launch (service worker v27); if the old shell sticks, close and reopen the home-screen app once.

## Food-log regrouping (2026-11-06): deployed

- Replaced meal *categories* with time-proximity groups. `group_meals()` now takes only `(meals, gap_minutes)`: no `tz`, no `MEAL_WINDOWS`, no Breakfast/Lunch/Dinner labels, no `kind` override. State still returns `groups` with `id`, `start_ts`, `meal_ids`, `count`, and totals.
- `meal_gap_minutes` default is now **30** (was 45), clamped to 5–120 server-side; Settings → **Food log** exposes "Group foods logged within (minutes)" and saving re-clusters past days immediately (grouping is derived). Accounts with an explicitly saved gap keep it.
- Group headers are the **start hour** (`12 PM`, or `13:00` in 24h), with food count and kcal, plus **Add food** and **Copy**. If two groups start in the same hour, those two headers fall back to the exact start time rather than repeating the hour. Food rows keep exact times.
- **Copy group** (`POST /api/meals/copy-group`, body `{meal_ids, date}`) duplicates every food in the group, its components and photos, keeping each food's clock time; the source is untouched. Same-date, empty, cross-day and >50-food groups are rejected. The UI sheet defaults to today for a past-day source and tomorrow for today, disables/refuses the source date, and stays on the source day with a toast after copying.
- Removed the Meal dropdown from Review and Manual. `meals.kind` remains in the DB and `/health/day` as legacy metadata; new entries default to `other`. Visible wording: **Food log**, **Edit food**, **Delete food**, **Add food**, **Copy this food to today**; scoped add says "Joins the <hour> group".
- Files: `server.py`, `static/app.js`, `static/app.css`, `static/index.html`, `static/sw.js` (`macrolog-shell-v30`), `tests/api_test.py`, `tests/browser_check.mjs`, `docs/APPLE_HEALTH.md`.
- Verification (local, 2026-11-06): API **203 passed** (new 30-min default, no-label, configurable window, copy-group, same-date/empty rejection, source-untouched checks); headless browser **140 checks, 0 fail**, no JS errors (hour headings, Add food scoping, group copy, same-day guard, 24h `13:00`, Food log setting saves/restores); foods 34; providers 53; adaptive 8; jev 21; schema 10; photos 11 (Pillow); auth_state 10; auth_race 7; icons 63 (Pillow).
- Mobile layout verified at 390×844: hour heading + total + "N foods" on one line, Add food/Copy buttons fit; settings card and copy sheet render cleanly.

- Commit `f33b8a4` "Replace meal categories with hour-labelled time groups" is pushed to `origin/main`; CI run `42314850492` is **success**.
- Deployed to the `foodlogger` LXC on 2026-11-06 23:54 UTC from `/root/macrolog-deploy-foodlog-20261106-235359.tgz` (1.1M, sha256 `d77f5027…`). Pre-deploy backups: code `/root/macrolog-code-backup-20261106-235359.tgz` (1.1M), DB `/root/macrolog-db-backup-20261106-235359.sqlite` (144K, `quick_check ok`, 111 meals / 155 items), photos `/root/macrolog-photos-backup-20261106-235359.tgz` (19M).
- Verification: service active (PID 7795, no tracebacks, only the known `GEMINI…KEY` warning); `.env` unchanged (sha `3beeed6d…`, 942 bytes, mtime 2026-10-30 14:54:52); data intact (111 meals / 155 items, `quick_check ok`); local `/healthz` 200. Public `/healthz` 200, `/api/state` 401, `/health/day` 401, `/auth/login` 302 to Pocket ID, `/` 302; `/sw.js` is `macrolog-shell-v30`; public `/app.js` contains `data-copy-group` / `copy-group` / `fmtHour`; deployed `index.html` contains `s-gap` and "Food log"; CSP/security headers intact. Live grouping probe with the deployed `group_meals()`: 2026-11-06 has 8 meals in 3 groups (5 AM, 12 PM, 3 PM), no `label` key, user gap resolves to 30.
- Ops note: extraction produced the usual benign macOS `LIBARCHIVE.xattr.com.apple.provenance` warnings; the running service recreated `app/__pycache__` (normal). iPhone/PWA clients pick v30 up on the next launch; if the old shell sticks, close and reopen the home-screen app once.

## Review save bar + copy pills (2026-11-12): deployed

- Commit `fbc58af` "Pin review save bar and fix copy-day quick pills" is pushed to `origin/main`; CI run `43324261462` is **success**. Service worker `macrolog-shell-v31`.
- Deployed to the `foodlogger` LXC on 2026-11-12 22:55 UTC from `/root/macrolog-deploy-review-20261112-225505.tgz` (1.1M, sha256 `507625ac…`).
- Pre-deploy backups: code `/root/macrolog-code-backup-20261112-225505.tgz` (1.1M), DB `/root/macrolog-db-backup-20261112-225505.sqlite` (180K, `quick_check ok`), photos `/root/macrolog-photos-backup-20261112-225505.tgz` (31M).
- Verification: service active (PID 10637, no tracebacks, only the known `GEMINI…KEY` warning); `.env` unchanged (sha `3beeed6d…`, 942 bytes, mtime 2026-10-30 14:54:52); data intact (200 meals / 248 items / 2 users / 32 weights, 19 photos, `quick_check ok`, `session.key` present); local `/healthz` 200, `/api/state` 401, `/health/day` 401. Public `/healthz` 200, `/api/state` 401, `/health/day` 401, `/auth/login` 302 to Pocket ID (PKCE/state/nonce intact), `/` 302 to `/auth/login`; `/sw.js` is `macrolog-shell-v31`; public `/app.js` contains `syncCopyQuick`; `/app.css` contains `sheet-review`; deployed `index.html` contains `review-actions`; CSP, nosniff, DENY and Referrer-Policy present.
- Ops note: SSH host key is no longer in `~/.ssh/known_hosts`; verification used a workspace-local pinned file `FoodLogger/.ssh/known_hosts_lxc` whose ED25519/ECDSA fingerprints match the values recorded in this memo (`mSR9zu…` / `3uXPHl…`). The LXC has no `curl`; probes use `python3`.
- iPhone/PWA clients pick this up on the next launch (service worker v31); if the old shell sticks, close and reopen the home-screen app once.

## Weight decimals + expanded macros + no-AI label (2026-11-17): deployed

- Commit `6a15274` "Keep weight decimals and show macro split on expanded foods" is pushed to `origin/main`. Service worker `macrolog-shell-v32`.
- **Weight readouts keep one decimal**: `U.weightShort()` replaces the old `weightInt()` (which rounded to a whole lb/kg). The Trend **Current** card and the daily weight-dock prefill now show e.g. `158.1`; the weight chart's imperial y-axis labels also keep one decimal. The prefill fix matters beyond display: tapping Log on a prefilled `158` used to record 158.0 instead of the real 158.1.
- **Expanded food rows show the macro split**: each component now has a second line with `P 17g · C 6g · Fib 0g · F 0g` (abbreviations have `title` labels: Protein/Carbs/Fiber/Fat). `max-height` for an open component list is `70vh` with `overflow-y:auto` so the taller rows cannot clip.
- **"manual" provenance label clarified**: the record source (typed in the Manual form or re-logged from Frequently logged, no model call) was shown as `· manual`, easily mistaken for the per-item macro mode. It now reads `· no AI` with a title ("Not an AI estimate — typed by hand or re-logged from history"), and the review sheet's provider line says **No AI estimate** for the same records. Editing a saved food now carries its `source` through, so opening/saving a hand-entered food no longer silently turns it into a photo/text record. The per-item `auto`/`manual` pill inside the review editor is unchanged: it controls whether changing grams rescales the macros.
- Files: `static/app.js`, `static/app.css`, `static/sw.js`, `tests/browser_check.mjs`.
- Local verification (2026-11-17): browser suite **158 checks, 0 fail**, no JS errors, including 5 macro-breakout checks and 3 weight-format/prefill checks; API **203 passed**; foods 34; providers 53; adaptive 8; jev 21; schema 10; photos 7 (Pillow absent locally); auth_state 10; icons 63 (Pillow). The browser suite had one unrelated Apple Health timing flake on the first run (token POST >900 ms); a fresh rerun passed, and a second fresh rerun after the final label change also passed.
- Deployed to the `foodlogger` LXC on 2026-11-17 20:17 UTC from `/root/macrolog-deploy-decimal-macros-20261117-201721.tgz` (1.1M, sha256 `14071b43…`). Pre-deploy backups: code `/root/macrolog-code-backup-20261117-201728.tgz` (1.1M), DB `/root/macrolog-db-backup-20261117-201728.sqlite` (212K, `quick_check ok`, 253 meals / 326 items), photos `/root/macrolog-photos-backup-20261117-201728.tgz` (39M).
- Verification: service active (PID 12815, `ActiveEnterTimestamp` 2026-11-17 20:17:29 UTC, no tracebacks); `.env` unchanged (sha `3beeed6d…`, 942 bytes, mtime 2026-10-30 14:54:52); data intact (253 meals / 326 items / 2 users / 33 weights, 157 estimates, `quick_check ok`); local `/healthz` 200, `/api/state` 401, `/health/day` 401. Public `/healthz` 200, `/api/state` 401, `/health/day` 401, `/auth/login` 302 to Pocket ID, `/` 302; `/sw.js` is `macrolog-shell-v32`; public `/app.js` contains `weightShort` (3), `c-macros`, `no AI`; `/app.css` contains `c-macros` (2); CSP, nosniff, DENY and Referrer-Policy present.
- Ops note: upload/extraction produced the usual benign macOS `LIBARCHIVE.xattr.com.apple.provenance` warnings. iPhone/PWA clients pick v32 up on the next launch; if the old shell sticks, close and reopen the home-screen app once.

### Re-logged label follow-up (2026-11-17): deployed

- Commit `d513e06` "Distinguish re-logged foods from hand-typed entries" is pushed to `origin/main`. Service worker `macrolog-shell-v33`.
- **Frequently logged chips now save `source: 'relog'`** instead of reusing `manual`. Rows show `· re-logged` (title: "Re-logged from Frequently logged — no model call"), and the review sheet shows **Re-logged from your history**. The Manual form still saves `source: 'manual'` and shows `· no AI` / **No AI estimate**. Editing a saved food preserves whichever source it has, and copies keep it too.
- Old quick-log records were stored as `manual` and cannot be distinguished retroactively, so they still show `no AI`; only re-logs created after this change show `re-logged`.
- `sourceBadge()` centralises the two row labels; `openReview()` centralises the two review labels. No server/API change.
- Local verification (2026-11-17): browser suite **160 checks, 0 fail**, no JS errors, including the new `relog` source, review-label, and row-badge checks; API suite was unchanged from the previous run (203 passed).
- Deployed to the `foodlogger` LXC on 2026-11-17 20:25 UTC from `/root/macrolog-deploy-relog-20261117-202551.tgz` (1.1M, sha256 `dc951d1e…`). Pre-deploy backups: code `/root/macrolog-code-backup-20261117-202556.tgz` (1.2M), DB `/root/macrolog-db-backup-20261117-202556.sqlite` (212K), photos `/root/macrolog-photos-backup-20261117-202556.tgz` (39M).
- Verification: service active (PID 12931, `ActiveEnterTimestamp` 2026-11-17 20:25:57 UTC); `.env` unchanged (sha `3beeed6d…`, 942 bytes, mtime 2026-10-30 14:54:52); data intact (253 meals / 326 items / 2 users / 34 weights, 157 estimates, `quick_check ok`); local `/healthz` 200, `/api/state` 401, `/health/day` 401. Public `/healthz` 200, `/api/state` 401, `/health/day` 401, `/auth/login` 302, `/` 302; `/sw.js` is `macrolog-shell-v33`; public `/app.js` contains `sourceBadge` (2) and `source: 'relog'`; CSP/security headers intact.
- iPhone/PWA clients pick v33 up on the next launch; if the old shell sticks, close and reopen the home-screen app once.

### Imperial protein goal in g/lb (2026-11-17): deployed

- Commit `5eea98b` "Show the protein goal in g/lb for imperial profiles" is pushed to `origin/main`. Service worker `macrolog-shell-v34`.
- **Settings → Goal → Protein** now reads **g per lb** when units are imperial (and **g per kg** metric). Storage stays canonical `protein_g_per_kg`; `U.proteinToDisplay()` / `U.proteinFromDisplay()` convert only at the display/input edge, and `btn-save` converts the entered ratio back to g/kg.
- The imperial field uses step `0.02` and range `0.36–1.36 g/lb` (the equivalent of the metric `0.8–3.0 g/kg`). Example: 2.0 g/kg displays as 0.91 g/lb.
- **Food-entry macros are unchanged and stay in grams**: a food's protein/carbs/fat/fiber are absolute macronutrient mass (nutrition-label grams), not a per-body-weight ratio. Only the goal-setting ratio needed the unit switch.
- Files: `static/app.js`, `static/index.html`, `static/sw.js`, `tests/browser_check.mjs`.
- Local verification (2026-11-17): browser suite **164 checks, 0 fail**, no JS errors, including 4 new protein-unit checks (imperial label/value, metric label/value, conversion back to g/kg, 1 g/lb = 2.2046 g/kg); icons 63; foods 34. API suite unchanged (no server change).
- Deployed to the `foodlogger` LXC on 2026-11-17 20:31 UTC from `/root/macrolog-deploy-protein-20261117-203121.tgz` (1.1M, sha256 `db5a3cb8…`). Pre-deploy backups: code `/root/macrolog-code-backup-20261117-203126.tgz` (1.2M), DB `/root/macrolog-db-backup-20261117-203126.sqlite` (212K), photos `/root/macrolog-photos-backup-20261117-203126.tgz` (39M).
- Verification: service active (PID 13040, `ActiveEnterTimestamp` 2026-11-17 20:31:28 UTC); `.env` unchanged (sha `3beeed6d…`, 942 bytes, mtime 2026-10-30 14:54:52); data intact (253 meals / 326 items / 2 users / 34 weights, 157 estimates, `quick_check ok`); local `/healthz` 200, `/api/state` 401, `/health/day` 401; deployed `index.html` contains `s-protein-label`, `app.js` contains `proteinToDisplay`/`proteinFromDisplay`; public `/healthz` 200, `/api/state` 401, `/health/day` 401, `/auth/login` 302, `/` 302; `/sw.js` is `macrolog-shell-v34`; CSP/security headers intact.
- iPhone/PWA clients pick v34 up on the next launch; if the old shell sticks, close and reopen the home-screen app once.

## Auto calorie target: ghost value + visible math + deficit fix (2026-11-17): deployed

- Commit `3f3a753` "Show the auto calorie target and fix its deficit math" is pushed to `origin/main`. Service worker `macrolog-shell-v35`.
- **Bug #2 fixed**: when `calorie_target` was null, `/api/state` fell back to raw `tdee_from_formula()` — maintenance, not a weight-loss target. Nick's live case showed 2,199 kcal while the formula target for -0.5 lb/wk is 1,949, and the adaptive engine (observed +0.169 kg/wk on 1,916 kcal/day) proposes 1,629 (BMR floor). `_target_snapshot()` now resolves the active target from the adaptive engine (formula fallback) and `GET_state`, `GET_history`, `GET_settings` and `PUT_settings` all use it; Today macros and the Settings field agree.
- **Bug #2 second cause**: unlocking auto did not run the adaptive loop, so a null target stayed null until the next weigh-in. The auto↔manual button and clearing a manual target now call `POST /api/adapt` immediately. `adapt_targets` also returns the formula target (not `None`) when locked/cadence/trend-disagreement early-returns.
- **Ghost target**: Settings → Goal → Calorie target is blank in auto mode with the calculated target as an italic placeholder (e.g. `1,629`). Typing a number switches the field to **manual** (`calorie_target_locked=true`, `auto_adapt=false`); clearing it returns to **auto** (`calorie_target=null`, `auto_adapt=true`). The "auto" button is a shortcut for the same two transitions.
- **Calculation detail**: `target_detail` carries `mode`, `target`, `auto_target`, `formula_target`, `bmr`, `seed`, `deficit`, adaptive details, `lines` and `hint`. The Settings card shows a one-line hint, a native `title` tooltip on the field, and a mobile-friendly **How this is calculated** disclosure with the full lines. Manual mode still computes an `auto_target` preview so clearing the field shows what auto would produce.
- **Activity default fixed**: `DEFAULT_SETTINGS.activity_factor` was 1.4 but the select only offers 1.2/1.35/1.5/1.7/1.9, so saving before choosing stored 0/1.0. Default is now 1.35; `renderSettings` maps legacy out-of-list values to 1.35 and save falls back to 1.35. This also keeps the formula/adaptive math consistent.
- Files: `server.py`, `app/adaptive.py`, `static/app.js`, `static/index.html`, `static/app.css`, `static/sw.js`, `tests/api_test.py`, `tests/browser_check.mjs`.
- Local verification (2026-11-17): browser suite **169 checks, 0 fail**, no JS errors (ghost auto target, typed→manual, clear→auto, auto/manual button, hint/tooltip/disclosure); API **208 passed** (new target breakdown/deficit/manual checks); adaptive 8; foods 34; icons 63. Nick-like probe: target 1,629, formula 1,949, seed 2,199, BMR 1,629, lines `BMR 1,629 × 1.35 = 2,199`, `Goal -0.5 lb/wk = -250/day → 1,949`, `Observed +0.4 lb/wk on 1,916/day → maintenance 1,800`, `Proposed 1,551, floored at 1,629`. Screenshot: `settings-auto-target.png`.
- Deployed to the `foodlogger` LXC on 2026-11-17 20:49 UTC from `/root/macrolog-deploy-autotarget-20261117-204914.tgz` (1.1M, sha256 `6e130562…`). Pre-deploy backups: code `/root/macrolog-code-backup-20261117-204919.tgz` (1.2M), DB `/root/macrolog-db-backup-20261117-204919.sqlite` (212K), photos `/root/macrolog-photos-backup-20261117-204919.tgz` (39M).
- Verification: service active (PID 13205, `ActiveEnterTimestamp` 2026-11-17 20:49:20 UTC); `.env` unchanged (sha `3beeed6d…`, 942 bytes, mtime 2026-10-30 14:54:52); data intact (253 meals / 326 items / 2 users / 34 weights, 157 estimates, `quick_check ok`); local `/healthz` 200, `/api/state` 401, `/health/day` 401; `/sw.js` is `macrolog-shell-v35`; deployed `server.py` contains `_target_snapshot`/`target_detail`/`auto_target`, `app.js` contains `renderTargetField`/`target_detail`/`auto_target`/`s-target-calc`; public `/healthz` 200, `/api/state` 401, `/health/day` 401, `/auth/login` 302, `/` 302; CSP/nosniff/DENY/Referrer-Policy intact.
- Nick's live auto target after deploy (read-only probe of the deployed DB and `app.adaptive`): stored target null, auto on, target **1,629**, formula 1,949, BMR 1,629, seed 2,199, observed +0.169 kg/wk on 1,916 kcal/day, maintenance 1,801, proposed 1,551. This is the fix for the "target higher than expected while gaining" report; the old `/api/state` fallback returned the 2,199 seed.
- iPhone/PWA clients pick v35 up on the next launch; if the old shell sticks, close and reopen the home-screen app once.

## Local Qwen provider: thinking off (2026-11-24): deployed

- Commit `35b6187` "Turn off hidden reasoning on self-hosted Qwen endpoints" is pushed to `origin/main` (`3f3a753..35b6187`).
- **Context**: Nick's profile now runs a self-hosted provider (`kind: custom`, `http://10.20.10.100:8082/v1`, model `qwen3.8-flash-next`, `shared: true`); DeepSeek is disabled but still shared. The Studio (`studio` = `10.20.10.100`, Mac17,15, 512 GB, M5 Ultra) runs llama.cpp: **8082** Qwen3.8-Flash-Next UD-Q6_K_XL (`--jinja`, 262K ctx, `--mmproj`, q8_0 KV, `-np 2`), **8083** nomic-embed-text, **8084** Qwen3.8-27B UD-Q4_K_XL (`--reasoning-budget 0`, text-only — no `--mmproj`, so it returns HTTP 500 "image input is not supported" on photos). All three use `--api-key-file ~/.studio_api_key` and bind `0.0.0.0`.
- **Bug**: llama.cpp serves Qwen3.8 with thinking on by default. Against the 1500-token estimate budget every call spent the whole budget on `reasoning_content` and returned empty `content` — measured on a real meal photo: 20.0 s, `completion_tokens: 1500`, 5918 reasoning chars, `finish_reason: length`, `content` empty — so the provider chain fell through to `StubProvider` and the UI would offer "Mixed plate (offline estimate)". Same response with `chat_template_kwargs.enable_thinking=false`: 269 tokens, valid JSON, 2.8 s.
- **Fix**: `_structured()` sends `chat_template_kwargs: {enable_thinking: false}` for `custom` providers whose model name contains "qwen" (top-level `enable_thinking` stays DashScope-only, for `qwenplan`); the 400/422 retry now also strips `chat_template_kwargs`, so a strict gateway degrades to plain JSON mode instead of failing. Files: `app/vision.py`, `tests/providers_test.py` (+2 checks). Providers 55 passed; API 208 passed against a throwaway server. No frontend change, so service worker stays `macrolog-shell-v35`.
- **Deployed** 2026-11-25 05:36 UTC from `/root/macrolog-deploy-qwen-think-20261125-053628.tgz` (1.1M, sha256 `b33f17d3…`). Backups: code `/root/macrolog-code-backup-20261125-053628.tgz` (1.2M), DB `/root/macrolog-db-backup-20261125-053628.sqlite` (256K, `quick_check ok`, 342 meals), photos `/root/macrolog-photos-backup-20261125-053628.tgz` (47M).
- **Verification**: service active (`ActiveEnterTimestamp` 2026-11-25 05:36:43 UTC), no tracebacks (only the known `GEMINI…KEY` warning); `.env` unchanged (sha `3beeed6d…`, 942 bytes, mtime 2026-10-30 14:54:52); data dir 700 `macrolog:macrolog`; data intact (342 meals / 445 items / 2 users / 37 weights / 180 estimates, `quick_check ok`); local `/healthz` 200, `/api/state` 401, `/health/day` 401; public `/healthz` 200, `/api/state` 401, `/sw.js` v35, `/app.js` unchanged.
- **Live probe** through the deployed code and the stored profile config (newest meal photo): payload keys `['chat_template_kwargs', 'model', 'response_format']`, `chat_template_kwargs = {'enable_thinking': False}`, provider `custom` / `qwen3.8-flash-next`, **2.5 s**, no `_provider_errors`, `meatballs & sauce 255 g / 390 kcal`, confidence 0.8 — no stub fallback.
- **Ops note**: if the Studio's 8082 is ever started without this app-side switch (e.g. a fresh checkout), add `--reasoning-budget 0` like 8084 or photos will silently degrade to stub estimates again. The 27B on 8084 needs `--mmproj` with the Qwen3.8-27B vision projector before it can serve photos as a fallback.
- Ops note: SSH to the LXC used the workspace-pinned `FoodLogger/.ssh/known_hosts_lxc`; the LXC has no `curl`, so probes used `python3`. Extraction produced the usual benign `LIBARCHIVE.xattr.com.apple.provenance` warnings (tar exit 0).

## Scratchpad field (estimation_reasoning): evaluated, not shipped (2026-11-29)

- Idea (from an external write-up): have the model emit an `estimation_reasoning` string before the item numbers, so it settles plate size / volume / hidden fats before committing to grams. Implemented as a prompt change and measured; **the app prompt was reverted, nothing was deployed or committed** — the shipped `MEAL_PROMPT` is unchanged from `35b6187`.
- Why it was rejected: on label-truth cases it bought nothing and cost latency. Synthetic Nutrition Facts fixtures (3 products, 2 prompt variants, 2 reps): **0.0% error on grams, kcal and kcal/100 g for both variants**, mean wall-clock **7.2 s with the scratchpad vs 3.5 s without**. On a real package-front photo (Rao's meatballs) it did move the estimate — 255–284 g / 440–480 kcal down to 227 g / 370–390 kcal — but there is no ground truth for that photo, so "different" could not be called "better".
- What is left in the working tree (untracked, additive, no runtime effect): `tools/label_eval.py` (grades a manifest of photos against label truth; `--prompt-file` grades a candidate prompt instead of the shipped one) and `tools/make_label_fixtures.py` (renders synthetic panels + manifest; needs the bundled Pillow python).
- To settle it later: 3–5 photos with a legible Nutrition Facts panel plus how much was eaten ("1 bar", "2 servings", "170 g"), run `tools/label_eval.py --manifest … --model qwen3.8-flash-next --base-url http://10.20.10.100:8082/v1`, and compare against that same manifest with a candidate prompt via `--prompt-file`. Weighed single-ingredient plates are the stronger test but need the per-100 g source for each item.
- Also learned while testing: the Studio no longer runs hand-launched llama.cpp — since the 2026-11-something reboot it runs **Splash** (`/opt/homebrew/Cellar/splash`), serving `unsloth/Qwen3.8-Flash-Next-GGUF` on 8082 and `unsloth/Qwen3.8-27B-GGUF` on 8084 (both `vision: true`, 262k ctx), plus llama-server for `nomic-embed-text` on 8083. Splash ignores `reasoning_effort`, `chat_template_kwargs.enable_thinking` and top-level `enable_thinking` — every call reports 0 reasoning tokens — so the app-side thinking-off patch from `35b6187` is now belt-and-braces rather than load-bearing. The canonical model ids are the full `unsloth/...-GGUF` names; the profile's `qwen3.8-flash-next` still resolves on 8082. First call after a restart costs ~1 min (cold load).

## Calibration loop fixed end-to-end + audit quick wins (2026-12-01): local only, NOT deployed

Two sessions of review + a second-model cross-review produced this batch. **Nothing is deployed or committed yet** (working tree: `app/adaptive.py`, `app/database.py`, `app/vision.py`, `server.py`, `static/app.js`, `tests/adaptive_test.py`, `tests/api_test.py`; `tools/label_eval.py` + `tools/make_label_fixtures.py` now scrubbed of the personal path / LAN IP and ready to commit).

**The calibration loop actually works now.** Before: corrections trained on junk (hand-typed meals, stub estimates, the user's own re-edits), food bucketing mis-sorted by substring ("kale chips"→alcohol via "ale", "eggplant"→protein via "egg"), the learned multiplier was silently discarded for any meal with components (totals were scaled, items weren't, and the save path re-sums items), and corrections were measured against the calibrated value instead of the model, so the loop cancelled itself. Fixed in four layers:
- **Gate** (`record_correction`): only meals with a server-stored real provider train it; first edit only; >2× edits rejected as typos (`CORRECTION_MAX_REL`). `PATCH_meal` now passes `provider` and the pre-calibration `prediction` (from `raw_json`) — the handler used to build `old` by hand and omit both.
- **Bucketing** (`food_group`): two-pass matcher (head-noun pass, then whole-word pass), deliberate prefix-stem list (`oat`, `ale`, …), protein first / alcohol last. Accepted coarse-bucket residuals pinned in tests (e.g. "ginger tea"→alcohol via `gin` head stem, "rice cake"→sweets).
- **Apply** (`apply_calibration`): items AND totals scale with the same multiplier; `meal.total == SUM(items)` invariant preserved (unit + API tests); client `openReview` applies the same `calibrated:{group,mult}` before display so review/save/DB agree. Estimate responses now carry `calibrated` (descriptor) and `raw` (the model's untouched payload, `_raw`); `saveReview` sends `raw` back.
- **Converge** (`pred_source` column, new-migration ALTER): corrections store whether `predicted` is the model's pre-calibration number (`model`) or the as-saved value (`saved_estimate`); legacy rows are honestly tagged `saved_estimate`. A calibrated meal whose user accepts the total still trains against the true model number (API test proves 500→556.5 measures vs 500).
- **Client provenance**: `saveReview` now sends `provider`/`model`/`confidence` for new meals (they were dropped, so every saved meal looked hand-typed and the loop never saw its signal — the exact bug the calibration feature existed to fix).

**Audit quick wins (batch 3 items M9 + parts of M16/M21 + independent fixes):**
- **M9 decompression bombs**: `app/vision.py` `is_bomb_image`/`image_dimensions` (stdlib PNG-header check + Pillow fallback; caps 50M px / 15k edge), enforced before provider calls in all 3 photo estimate endpoints (413), before `encode_image` send, and before `_downscale_photo` decode. Proven live with a 70-byte 4.9-gigapixel PNG (413) vs a real photo (200). Unit tests: 5.
- **`_num` overflow 500s**: `float(10**400)` raised `OverflowError` → 500 on every numeric endpoint. Now `(ValueError, OverflowError)` → 400. Adaptive float parsers guarded the same. API tests: 3.
- **Error-body leak**: `{type(e).__name__}: {e}` echoed on 500s (paths, internals, upstream bodies) replaced with generic messages; detail stays in server log. Intentionally kept: the provider-tester's own diagnostics (its purpose) and server-log prints.
- **Ollama reachability cache** now keyed per base URL (two Ollama hosts no longer share one up/down verdict).
- **Save ordering**: `POST_meals` inserts the meal (and items) before promoting photos; any failure between deletes the row so no half-saved meal references missing items — temps stay for the 6h sweep.
- **`/api/export` corrections** carry `meal_id` + `pred_source` (transparency + tests need it).
- **Schema**: `estimates.pred_source TEXT NOT NULL` via idempotent ALTER migration; fresh DBs get it from SCHEMA.

**Local verification (2026-12-02, throwaway `MACROLOG_DATA` servers only; the live instance was not touched):** foods **41** · providers 55 · **adaptive 53** · jev 21 · schema_migrate 10 · photos 7 · auth_state 10/10 · auth 51 · auth_race 7 · **api 228** — all 0 failed. `icons_test` still needs Pillow locally (CI installs it). `node --check static/app.js` clean; `py_compile` clean.

**Follow-up batch (commits fd89e09, 5497172, pushed):**
- **Foods folding** (`app/foods.py`): `bell pepper`/`sweet pepper` fold to "Pepper" with "Bell" as detail (they labelled "Bell" because `pepper` is a drop-word); `light beer` → "Beer" (the marketing word alone swallowed the food); `molasses` keeps its mass-noun tail (was "Molass"); `brussels` keeps its proper-noun s. `whole milk` deliberately NOT folded — the pair is also a fat level in front of other foods ("whole-milk yogurt" must stay a yogurt); the standalone "Whole milk" → key "food" is pinned as an accepted coarse-bucket limitation with the reasoning in `tests/foods_test.py`. foods 34 → 41 checks.
- **M20 closed**: the Jev photo cross-check is a per-user opt-in (`jev_crosscheck`, default off). The operator `JEV_API_KEY` only enables the capability; photos never leave via the shared key without the user's own checkbox. Settings payload exposes `jev_available`; UI checkbox hidden unless available; README privacy wording fixed. api 223 → 228.
- **CI/deps**: Actions matrix 3.9 + 3.12 (fail-fast off) so the README support floor actually runs; `requirements.txt` pins the optional extras (pillow, cryptography) to the CI-validated versions; README points at it.

**Deploy-hardening batch (commit b4623d4, pushed):**
- **M18**: `provision.sh` re-runs are safe — `rsync --delete` excludes `.venv`, `tls/`, and the live sqlite files (it used to wipe the provisioned venv and certs); a running service now gets `systemctl restart` instead of the no-op `enable --now`; backup hint uses the real `data/macrolog.sqlite` + WAL-safe `.backup`.
- **M19**: `make-cert.sh` issues an end-entity leaf (`CA:FALSE`, no `keyCertSign`). The old self-signed cert was an unconstrained **root CA** trusted on the iPhone whose unencrypted key sat on the server. Verified with a throwaway `openssl` run (extensions checked).
- **M17**: opt-in `MACROLOG_STRICT=1` in provision.sh → root-owned code, `.env` `root:macrolog 0640`, systemd drop-in (`ProtectSystem=strict` + kernel/cgroup/namespace/AF filters). Default layout unchanged so existing hosts don't shift until you verify on the LXC.
- **M22**: README's Backups section (WAL-safe `.backup`, restore, plaintext-key warning) already covers it; provision summary now points at it.
- CI: health probe reads `/api/state` instead of `/healthz` (OIDC-safe).

**Version stamp in the UI (commit 9330373, pushed; CI green):**
- Settings ends with e.g. **"Version 1.2.3 · published Nov 30, 2026"** (dev checkouts: "Version a92b717 · development build"). `/api/state` carries `build {version, released, commit?, source}`.
- `VERSION` file = release stamp; `.gitattributes` marks it `export-subst` so `git archive` bakes the tag into release artifacts (verified: test tag → `version: v9.9.9-test`). git export-subst has **no date keyword** (`%(ci)` is a reflog action, `%(commits:short)` counts commits — both dead ends), so the publish date lives in `BUILD.json`, which `deploy/release.sh` copies into the deployment; a dirty-tree rsync can forge neither.
- `deploy/release.sh`: tag → `dist/<tag>.tar.gz` (`git archive`) → scp → rsync into `/opt/macrolog` (keeps `data/`, `.env`, `.venv`, `tls/`) + `BUILD.json` → restart; failed start restores the previous code from a code-only backup. `--no-deploy` = artifact only. Not run against the live host.
- The old Settings "Build <asset-mtime>" line is replaced by the version line (kept as fallback for old shells). api_test 228 → 232. Full suite green; README documents the release flow.

**v1.0.0 published to the LXC (2026-12-01 17:32 UTC):** tag `v1.0.0` → `git archive` (export-subst stamp + `BUILD.json` written build-side) → scp → `cp -a` swap into `/opt/macrolog` preserving `data/`, `.env`, `.venv`/system-interpreter reality → restart. Live verified: `/healthz` 200 from outside, `https://foodlogger.theschochs.com` serving, Pillow importable (system python3), settings/data intact. Notes: the host has **no rsync** (deploy must use tar/cp swaps, not rsync), **no curl** on the host (verify from outside), and its **SSH host key changed** this session (connected with accept-new; `~/.ssh/known_hosts` is not writable from this sandbox — worth re-checking the key and pinning it on the Mac). Old release dir removed after health check. Settings on the live site now shows "Version 1.0.0 · published Dec 1, 2026".

**Publish follow-up (fdd8b4e, redeployed to LXC):** user couldn't see the version — root cause: the first swap started the service before BUILD.json existed, and `BUILD = _build_stamp()` froze the stamp at import; my later manual restart didn't fix what the user saw because their open tab held old cached JS. Fixed properly: (1) the stamp is re-read whenever VERSION/BUILD.json change on disk — publishing a stamp needs **no restart**; (2) new public **GET /version** (no auth, like the webmanifest) so "which version is live?" is curl-able — live: `{version: 1.0.0, released: 2026-12-01T17:36:00Z, commit: fdd8b4e, source: release}` through HTTPS. Tag v1.0.0 re-cut onto fdd8b4e (the deployed commit). api 234. Told user: hard-refresh (Cmd+Shift+R) the PWA to pick up the new shell. macOS bsdtar leaks `LIBARCHIVE.xattr.*` pax headers into tarballs — harmless on GNU tar hosts but noisy; add `--no-xattrs`/`COPYFILE_DISABLE=1` when staging tarballs.

**Deferred, not touched:** M1 (SSRF allowlist — loopback/LAN providers are a core feature, needs an operator allowlist design), M2/M3 (shared-provider consent, session revocation), M17 (systemd `ProtectSystem=strict` — needs on-LXC verification before flipping), M18 (provision.sh), M19 (make-cert.sh CA constraints), M21 (Dockerfile), M16's draft-before-redirect half, frontend recrop races, M22 (backup docs). Also left: `macrolog/data` untouched; no deploy.

## Add-food was completely broken: two ReferenceErrors in app.js (2026-12-01): fixed locally, NOT deployed

Reported as "I can't add food with the latest version — when I click a frequently
logged food the dialog goes away and I'm at the main screen for the day." Root
cause was **not** in the quick-add chip path. Two plain `ReferenceError`s in
`static/app.js`, in a file that ships un-bundled with no build step and no
linter, so nothing between an edit and production could see them:

1. `openReview` read a bare `estimate`, but the parameter is destructured to
   `estimateIn`. So `openReview` threw **on every call**, everywhere: chip
   re-log, photo estimate, text estimate, editing a saved meal. The visible
   symptom came from the aftermath — the chip handler had already hidden the Add
   backdrop, so the same click bubbled to the backdrop's tap-outside handler,
   whose `e.target.id === 'add-sheet'` test then passes because `e.target` is an
   orphaned node no longer inside the backdrop. Net effect: tap a staple,
   everything closes, no food added. Introduced by `9c80462` (Rescan photo).
2. `saveReview` read `editingId` **above** its own `const` — a temporal dead
   zone read that threw "Cannot access 'editingId' before initialization" on
   **every** Save. The primary button on the review sheet did nothing but toast
   an error. So even after fixing (1), nothing could be logged.

Fixes (`static/app.js`):
- `openReview` uses `estimateIn` (which is what actually carries a saved meal's
  `photos` on the edit path, so Rescan keeps working).
- `editingId` declared before first use in `saveReview`.
- **Structural guard for the confusing half of the symptom**: new
  `backdropTapCloses(e, sheetId, closer)` answers "was this a tap on the dim
  area?" by hit-testing the pointer against the sheet panel's rect instead of
  trusting a DOM tree that another handler may have replaced mid-dispatch. All
  six sheet backdrops (add, review, manual, copy-group, health-guide, provider)
  now go through it. Verified both directions: a tap on the dim strip still
  dismisses, a tap inside the panel never does.
- Service worker `macrolog-shell-v35` → **v36**. The worker is network-first, so
  the next deploy flips every user at once — and a stale worker is the classic
  reason a fix "doesn't arrive".

**Prevention (the part that outlives this bug).** `tools/scope_scan.mjs` resolves
identifiers the way the JS engine does (vendored acorn, MIT, `tools/vendor/`
with LICENSE/AUTHORS and refresh notes) and reports `unresolved` / `TDZ` reads —
exactly the two classes above. `tests/appjs_guard_test.py` runs it over
`static/app.js` plus the shell-cache-version rule; `tests/scope_scan_test.mjs`
holds 15 fixtures proving the scanner fires on each bug class and stays silent
on the safe idioms. Notes that mattered:
- The program scope must be fully bound **before** any read is resolved, or every
  forward reference to a module-level `const` helper is a false positive (~2,000
  on this file) and the guard gets switched off. Block scopes are still filled on
  entry, which is also what lets an inner `let` shadow an outer name and turn a
  real TDZ into a finding.
- Deferred vs eager decides the rest: a read inside a function body or template
  literal runs after the script evaluated, so a later `const` is fine; the same
  read at top level is a genuine `ReferenceError`. No name allowlist anywhere —
  an allowlist would hide the next bug that reused an allowlisted name.
- `node --check` cannot catch any of this: it validates syntax, not name
  resolution. Both shipped bugs parse cleanly.
- CI: new "Client reference guards (app.js)" step in `.github/workflows/tests.yml`.
  Needs no network (parser vendored); `actions/checkout` already provides node.

**Tests.** `tests/verify_add_food_flow.mjs` drives the reported gesture with real
CDP mouse press/release (not `el.click()`), and asserts against the **server**,
not the DOM: chip → review opens prefilled → Save stores the meal → zero page
errors. 12 checks. Proven red on the old code — it fails 5 checks and shows the
exact reported symptom (`onDayView: true`, and `meals 3 -> 3`, i.e. the food
silently lost) — and green after the fix. 6 new real-tap checks added to
`tests/browser_check.mjs` (chip handoff, zero page errors for the tap, dim-area
dismiss, panel tap does not dismiss).

**Local verification (2026-12-01, throwaway `MACROLOG_DATA` servers only; the
live instance was not touched):** appjs_guard 11 · scope fixtures 15/15 ·
browser_check **176 checks, 0 fail, no JS errors** · verify_add_food_flow **12,
0 fail** · api **234** · foods 41 · providers 55 · adaptive 53 · jev 21 ·
schema_migrate 10 · photos 11 · auth_state 10/10 · auth 51 · auth_race 7 ·
icons 63. All 0 failed.

**Deployed 2026-12-01 21:12 UTC** as commit `c4f23ef`, published to the LXC as
**1.0.1**. CI run 46746001971 **success** (the new guard step green on a clean
runner). Pushed to `origin/main`.

- **Deploy method**: `git archive HEAD` → tar (no `data/`, no `.env`) → scp →
  `systemctl stop` → extract over `/opt/macrolog` → drop `__pycache__` →
  `chown -R macrolog:macrolog` → `chmod 700 data` → start. No `git`/`rsync`/`curl`
  on the host, so the archive route is the only workable one (unchanged finding).
- **Pre-deploy backups** (`/root/`, stamp `20261201-211209`): code
  `macrolog-code-backup-…tgz` (1.1 MB), DB `macrolog-db-backup-…sqlite`
  (282,624 B, **written with Python's sqlite `backup()`** — the live DB had a
  4.1 MB WAL against a 250 KB main file, so a file copy would have captured an
  **inconsistent** database; the backup was opened and verified to hold all 412
  meals), photos `macrolog-photos-backup-…tgz` (55.7 MB), release archive
  `macrolog-deploy-…tgz` (1,173,496 B, byte-identical to the upload).
- **Post-deploy verification**: row counts identical before/after (meals 412,
  meal_items 529, users 2, weights 41, estimates 187), `pragma integrity_check`
  → `ok`, 37 photo files on disk. `/opt/macrolog/.env` sha256 still
  `3beeed6d…`, 942 bytes, mtime unchanged — never overwritten. Service active,
  MainPID 33714, no new errors in the journal (the two `Request timed out` lines
  predate the restart and come from the old PID; the `GEMINI…KEY=` warning is the
  long-standing malformed `.env` line). Served `app.js` contains all 7
  `backdropTapCloses` and **zero** occurrences of the broken
  `estimate && estimate.photos`; served `sw.js` reports `macrolog-shell-v36`.
- **Functional proof against the shipped code**: live auth is **OIDC only** (no
  password path), so a real-user session can't be forged — and none should be.
  Instead the deployed `server.py` + `static/` were fetched from the LXC and
  `tests/verify_add_food_flow.mjs` run against that exact production code on a
  throwaway database: **12/12 checks, no page errors**. Production bytes proven.
- **`/version` note**: it initially still reported `d739629` because `BUILD.json`
  is release-only (written by `deploy/release.sh`, gitignored) and a `git archive`
  has no `.git` to derive a stamp from — a designed fallback, not a bug. Wrote
  `BUILD.json` by hand and recorded it honestly as `source: hotfix-rsync` (the
  stamp must not claim a `release` artifact that was never produced by
  `release.sh`; the endpoint reports `source: release` because it normalises, but
  the file says what it is). Live `/version` → `1.0.1 · c4f23ef`.
  **This deploy is an rsync of the committed tree, not a tagged `release.sh`
  artifact — no `v1.0.1` tag exists.** Next real release should go through
  `deploy/release.sh` so the artifact, tag, and stamp line up.
- **Host key**: `10.20.10.33` is not in `~/.ssh/known_hosts`; it is pinned in the
  project's `.ssh/known_hosts_lxc`, which matches the presented ed25519 key
  exactly (verified byte-for-byte before connecting), so the deploy used
  `-o UserKnownHostsFile=$PWD/.ssh/known_hosts_lxc -o StrictHostKeyChecking=yes`.
  Do not auto-accept this host key into `~/.ssh/known_hosts` without checking it
  against that file; the last session's "host key changed" note is explained by
  the pin living in the project, not by an actual key change.
- **Told the user** to hard-refresh (Cmd+Shift/R on the PWA) so the v36 shell
  replaces the cached broken one.

## Review sheet: "Save & add another food" was unreachable without scrolling (2026-12-01): deployed as 1.0.2

Asked as "is there a way to move the buttons off to the right of the panel so
it's easy to save without having to scroll?" Measured before changing anything,
because the ask was broader than the defect: **Cancel and Add to log were
already pinned** and visible on open at 1342x496, 1280x800, 900x700 and 390x844.
The only action needing a scroll is **"Save & add another food"**, which lives
inside the scrolling body, so the pinned footer does not cover it.

Worse than "scroll to the bottom": with a **single-item** meal the button already
sat at **y=736 in a 496px-tall window**, while 380px of body scrolled underneath
the pinned bar — you scroll and see nothing arrive.

Fix (`static/app.css`): `position: sticky; bottom: 0` on the button inside the
scroller — reachable without scrolling, and it settles into its normal slot at
the end of the list once you scroll there, which is the dynamic behaviour asked
for. Needs an opaque background + fade (same trick as `.save-bar`) or component
rows read through it while floating; the pinned footer also got a background so
nothing shows through the seam. Dropped to `static` under
`prefers-reduced-transparency`, since the float paints over content.
Shell cache v37, guard `MIN_SHELL_VERSION` 37.

Alternatives measured, not guessed:
- **Right-hand rail** (what was literally asked): works at wide sizes — all three
  buttons visible and the component editor got *wider*, 567→717px, because the
  sheet can grow past its 620px cap. Rejected because it only helps wide
  screens and costs ~40% of the width on a phone, while the sticky button fixes
  the actual defect everywhere with no layout change.
- **Stacked footer**: actively worse — at 1342x496 **all three** buttons went
  off-screen, because the bar grows taller than the space left under a 92vh
  sheet.

**Test-design lesson worth keeping.** The first three assertions were written on
on-screen position and were **vacuous** — "visible just above the footer" is
true whether the button is floating or settled, so they passed with the CSS
removed. `offsetTop` looked like a cleaner discriminator and is also useless:
while sticky, `offsetTop - scrollTop` is *constant* (measured 601 at 0/25/50/90/
100% scroll). What actually separates the states is the gap to the last component
row: ~a viewport of overlap while floating (−3234px at scroll 0) vs resting below
it once settled (−85px, negative being the scroller's bottom padding). Both
directions are now asserted, so a non-sticky button and a stuck-forever button
each fail exactly one. Proven: with the CSS deleted, "is sticky", "reachable
without scrolling" and "floats over the list mid-scroll" all go red while
"settles into its own slot" correctly stays green.
Also: a backtick inside a comment **inside a template literal** closes the
literal — a `// ... \`offsetTop - scrollTop\` ...` comment turned
`tests/browser_check.mjs` into a syntax error at an unrelated line. No backticks
in comments inside eval templates.

Two probe scripts of mine were misleading before that: they injected prototype
CSS *after* `openReview()`, which rebuilds the review DOM and silently discarded
it, so a variant measured as unstyled with no error — "top-sticky doesn't work"
was my harness, not the browser. And a stale `document.getElementById` left in
Node-side code, plus one probe reusing DOM across viewport changes, produced a
fake "save bar hidden at 1342x900" that a fresh page load disproved.

**Deployed 2026-12-01 21:37 UTC** as commit `873aa13`, published as **1.0.2**. CI
46750725774 **success**. Same procedure as 1.0.1: `git archive` → tar (no
`data/`, no `.env`) → scp → stop → extract → drop `__pycache__` →
`chown -R macrolog:macrolog` → `chmod 700 data` → start.
- Backups `/root/macrolog-{code,db}-backup-20261201-213710.*` (DB again via
  sqlite `backup()`, verified to hold all 413 meals); photos backup from the
  1.0.1 deploy still on disk (photos unchanged by this release).
- Rows identical before/after (meals 413, meal_items 530, users 2, weights 41,
  estimates 187), `integrity_check` ok, `.env` sha256 still `3beeed6d…` / 942 B,
  service active, no new journal errors.
- Served `sw.js` = `macrolog-shell-v37`; served `app.css` contains the sticky
  rule. `/version` → `1.0.2 · 873aa13`, again hand-stamped `source:
  hotfix-rsync` — **still not a tagged `release.sh` artifact, and no `v1.0.2`
  tag exists.**
- Functional proof against the shipped bytes: fetched `server.py` + `static` +
  `app` off the LXC and ran the full browser suite against that exact production
  code on a throwaway DB — **180 checks, 0 failed, no JS errors**, with
  `anotherSticky` / `anotherFloatsMidList` / `anotherSettledAtEnd` all true.
  Live auth is OIDC-only so no user session was touched.

**Unrelated finding, still open and NOT fixed:** at 1342px the sheet is capped at
620px, so in a screenshot the "GENERAL DESCRIPTION" input and a component row's
AUTO/delete controls render clipped behind the scrollbar gutter. Pre-existing,
independent of this change, worth a look. Also unexplained from the user's
screenshot: a re-log reading **10 kcal · P0 C9 F0 · fiber 9 at 50% confidence** —
9g carbs should be ~36 kcal, not 10, so either the food really is odd (fiber
supplement?) or the re-log path mis-carries macros. Ask which food that was.

**Local verification:** browser_check 180 checks / 0 failed / no JS errors (both
locally and against deployed production assets); verify_add_food_flow 12/12;
appjs_guard 11; scope scan 0 findings; api 234; icons 63; foods 41; providers 55;
adaptive 53.

**Told the user** to hard-refresh (Cmd+Shift+R) to pick up shell v37.

## Psyllium calories were under-counted: added a calorie-vs-macro sanity hint (2026-12-01): deployed as 1.0.3

Follow-up to the open question from the 1.0.2 entry ("re-log read 10 kcal · P0
C9 F0 · fiber 9 — is that a data bug?"). **It was.** The user supplied a photo of
the bag, which settled it: **35 kcal per 2 level tbsp (10 g)**, Total Carbohydrate
8 g, Dietary Fiber 7 g, Soluble 6 g, Insoluble 1 g, Protein 0, Fat 0.

The label also resolves the fibre convention question that was still open in the
previous entry: 35 kcal on 8 g carb with 0 fat/protein is **4 kcal per gram of
TOTAL carbohydrate, fibre included** — gross carbs. Same convention the app's UI
already declares ("Fiber *of carbs*", plus the clamp keeping `fiber <= carbs`) and
the same one that makes other logged foods correct (oats: 150 stored vs
4*27 + 4*5 + 9*3 = 155 implied). My earlier hedge that the 10 kcal might be
defensible was wrong, and I only had it because I had not seen the label — worth
remembering that "internally consistent" is not "correct": the stored row is
consistent with *a* rule, and that rule was still the wrong one.

What the estimate actually did: stored **8.6 g carbs and 8.6 g fibre** (fibre set
equal to total carbohydrate) and then priced the remainder at roughly nothing.
**10 kcal matches neither gross (34) nor net-of-fibre (0)** — it is inconsistent
under either convention. Undercounts 25 kcal per serving, and has done so on
**19 rows** of the log. Also corrected a wrong inference of mine: the 10 g portion
is right — the bag's serving size is literally "2 level tbsp (10 g)"; the "17 g"
in the specific-description text is a different (wrong) number, not the true
portion.

Change (`static/app.js` `refreshTotals`, `static/index.html`): a derived hint when
entered calories fall well below the floor implied by the macros on screen
(`4*carbs + 4*protein + 9*fat`, carbs gross). It **surfaces and changes nothing** —
no override of a model estimate or a user entry, no migration of stored data,
because only the user has the bag. Own element `r-kcal-check`, *not* `r-warn`,
which the provider warning overwrites. Shell cache v38, guard minimum 38.

Thresholds were **tuned against the 530 already-logged items**, not picked: floor
>= 30, under 60% of floor, >= 20 kcal short → flags **exactly the 19 psyllium rows
and no other food in the log**. The floor is what keeps genuinely zero-calorie
fibre quiet — sunfiber is legitimately 0 kcal/g and must never nag; loosening the
floor to 25 started flagging it (30 rows). First cut used floor/deficit >= 40 and
**missed the actual reported meal** (its floor is 34), which is the failure mode
to watch for: a guard tuned on intuition rather than real data flags the
theoretical cases and misses the one in front of you.

Tests: 5 checks (positive on the reported case and a doubled portion; silent on a
mixed meal, a high-fibre honest one, rounding drift, zero-calorie supplements,
sundefiber). Non-vacuity proven: forcing the hint off turns the 3 positive checks
red while both "stays quiet" checks correctly stay green.

**Deployed 2026-12-01 21:54 UTC** as commit `703f550`, published as **1.0.3**.
CI 46753820087 **success**. Same procedure and same safety properties as 1.0.1/1.0.2:
`git archive` → tar (no `data/`, no `.env`) → scp → stop → extract → drop
`__pycache__` → `chown -R macrolog:macrolog` → `chmod 700 data` → start; DB backed
up first via sqlite `backup()` (verified, 413 meals). Rows identical before/after
(413/530/2/41/187), `integrity_check` ok, `.env` sha256 still `3beeed6d…` / 942 B,
service active, no new journal errors. Served `sw.js` = v38, served `app.js`
contains `r-kcal-check`. `/version` → `1.0.3 · 703f550`, hand-stamped
`source: hotfix-rsync` — **still no tag, still not a `release.sh` artifact**; three
deploys now, all out-of-band. Functional proof against shipped bytes: fetched
`server.py` + `static` + `app` off the LXC and ran the whole browser suite against
production code on a throwaway DB — **185 checks, 0 failed, no JS errors**.

**Still open, deliberately not touched:**
- The **estimator's fibre handling** — the root cause. The hint only surfaces the
  symptom; every future psyllium-ish estimate will still come back ~3.5x low
  until the prompt/post-processing is fixed or the food is corrected by hand.
- The 19 existing under-counted rows: 19 × ~25 kcal. Fixing history is a data
  migration the user has not asked for (they chose "surface the disagreement,
  don't change values").
- Wide-viewport clipping in the review sheet (component row's AUTO/delete controls
  and the general-description input sit behind the scrollbar gutter) — visible in
  both screenshots, pre-existing, unrelated.

**Local verification:** browser_check 185 / 0 failed / no JS errors (locally and
against deployed production assets); verify_add_food_flow 12/12; appjs_guard 11;
scope scan 0 findings; api 234; icons 63; foods 41; providers 55; adaptive 53.

**Told the user:** hard-refresh (Cmd+Shift+R) for shell v38.

## Estimator fibre under-count fixed at the root (2026-12-01): deployed as 1.0.4

The 1.0.3 entry named this as the real open item. Done. **The prompt was not the
live cause, which is the part worth remembering.** Every psyllium row in the DB is
`source=relog` with `provider` unset and no raw estimate: the vision model is not
involved in the recurring error at all. One bad estimate was reviewed and saved,
which made it the **quick-log chip template**, and every one-tap re-log replays it
verbatim. Nineteen entries were copies of the first. The estimator was asked once,
never corrected. Consequence: **the review sheet is a correctness boundary, not a
convenience**, and a prompt change alone cannot fix this class — there is no model
call left to fix.

Two changes, because a prompt is a request and this is arithmetic:
- **Prompts** (all three: photo, merged capture, text) now state how carbs are
  *priced*, not just how fibre relates to them. They already said "fiber is a
  NUMBER WITHIN the carb figure" — arguably what pushed the model to collapse
  carbs onto fibre — but never said carbs are priced gross. They now do, with the
  psyllium case worked explicitly ("8 g carbs / 7 g fibre / 0 fat / 0 protein is
  ~35 kcal, never 10").
- **`server._repair_estimate_calories`**, applied from `_genericize_estimate` so it
  covers all four estimate paths. Where an item's calories are impossible for its
  own macros, the estimate is raised to the macro floor. Calories only, never a
  macro lowered. Window: floor >= 30, < 60% of floor, >= 20 kcal short. Tuned
  against 530 logged items: matches the 19 psyllium rows and **no other food**
  (cooked carrots, peas, cabbage, broccoli, kimchi, brazil nuts, dates, sunfiber
  all sit in that band and stay untouched). Sunfiber is the load-bearing case —
  genuinely ~0 kcal/g, and inventing 28 kcal for it would be worse than the bug.
  Type-preserving (10 -> 34, not 34.0); NaN / negative / non-numeric left exactly
  as found so upstream breakage surfaces instead of being normalised away.

**Scoping verified on deployed code, not assumed:** `_repair_estimate_calories`
is reachable from `_genericize_estimate` only (5 call sites, all estimate
endpoints). `POST_meals` does **not** call it — hand-entered values are never
rewritten. This was checked by reading the live `server.py` source for the
`POST_meals` body, not by trusting intent.

New `tests/estimate_repair_test.py`, 44 checks, wired into CI. Non-vacuity
proven: disabling the repair yields 10 named failures and exit 1.

**Two deploys of my own went wrong here, both worth keeping.**
1. **The service was left inactive for ~30 seconds on the live app.** The deploy
   script had `set -e` and a `tar` that failed (a bad output path from a
   malformed redirect), so the script aborted *before* `systemctl start`. Caught
   by checking live state instead of assuming success; restored service first,
   then re-staged. Lesson: a deploy script that can exit between `stop` and
   `start` must put `systemctl start` on a rollback path (`if ! tar ...; then
   systemctl start; exit 1; fi`), and **verify the artifact exists and is
   byte-identical on the remote before stopping the service at all.** The fixed
   run does exactly that, and adds an import smoke test before start.
2. A probe hit `/api/estimate/text`; the real route is **`/api/estimate-text`**
   (hyphen, `resource == "estimate-text"`). A throwaway server has a **stub
   provider**, so a live estimate call there returns synthetic numbers — it
   cannot validate a prompt change. Do not read a stub response as evidence. The
   prompt edit is therefore **unverified against a real model** (needs the
   Gemini key); the deterministic repair is what carries this fix, and it is
   verified.

**Also confirmed, still open and NOT fixed:** `raw_json` is empty on **all 418
meals**. `add_meal` writes `raw_json=json.dumps(body.get("raw") or {})` and the
client sends `raw` only under `if (!editingId && reviewRaw)` — so the model's
pre-calibration estimate is never persisted, which undercuts the adaptive
correction loop built to learn from it. Separate defect, needs its own fix.

**Deployed 2026-12-01 22:03 UTC** as `2cff9fc`, published **1.0.4**. CI
46755332430 success (36s, includes the new suite). Procedure as before, plus
remote byte-size match and an import smoke test before start. Backups
`/root/macrolog-{code,db}-backup-20261201-220233.*` (DB via sqlite `backup()`,
verified). Rows identical before/after (418/535/2/41/187 — 418 because a probe
test meal landed on the *throwaway* server, not production; production counts
unchanged across the deploy), `integrity_check` ok, `.env` sha256 still
`3beeed6d…` / 942 B, no new journal errors. `/version` → `1.0.4 · 2cff9fc`,
hand-stamped `source: hotfix-rsync`; **four deploys now, none tagged, none
through `release.sh`.**

**Verification against shipped bytes:** fetched `server.py` + `app` + `static` off
the LXC and ran the suites against production code — **44 estimate-repair checks
and 185 browser checks, 0 failed, no JS errors.** Local: verify_add_food_flow
12/12; appjs_guard 11; scope scan 0; api 234; icons 63; foods 41; providers 55;
adaptive 53; jev 21; photos 11; schema_migrate 10; auth 51; auth_state 10/10;
auth_race 7. Shell v39.

**Left as decided:** the 19 existing psyllium rows are not migrated (surface,
don't rewrite). New estimates come out right; the old chips still replay the old
number until that food is re-reviewed once and saved, which overwrites the
template.

## Caught and fixed a self-inflicted calibration regression (2026-12-01): deployed as 1.0.5

Went looking for the `raw_json` "defect" the 1.0.4 entry claimed. **The defect
does not exist, and I reported it anyway** — worth recording how, because the
mistake is the reusable part.

I read 418 production rows with empty `raw_json` and inferred broken plumbing.
The plumbing is fine: driving the actual browser save path (`openReview(data)` →
`btn-save-review`) stores `raw` **every** time — 455 bytes, provider set, provider
surviving into the row. The rows are empty because they predate `9fa073e`, which
*added* the feature, and because a stale service worker kept serving the old
`app.js` — the very thing every shell-version bump today was meant to evict. I
mistook a stale client cache for dead code. **Lesson: before claiming a code path
is broken, exercise that code path.** Reading the table is evidence about history,
not about behaviour.

**But the investigation found a real regression I had shipped 30 minutes earlier.**
`_raw` is captured in `_run_chain`, *before* `_genericize_estimate` runs. So
`_repair_estimate_calories` raised the reviewed/saved item to 34 while `raw_json`
kept the model's 10. The adaptive calibrator reads `raw_json` as the model's
pre-calibration prediction and compares it to what the user saved, so it would
have measured a **24 kcal model error that never happened**, implying a **0.29x
multiplier** — 71% under, and self-reinforcing, since calibrated estimates get
saved and re-measured. Once learned it would scale *every* future estimate down
by ~3.4x. **A guard that feeds a self-reinforcing miscalibration is worse than no
guard.** My 1.0.4 "fix" contained the seed of a much larger bug.

`_reconcile_raw_with_repairs` mirrors each repair into the raw item and adjusts raw
totals by the **total repair delta** (not per-item recomputation, so raw totals stay
internally consistent even when the model's own totals were not). The reconciled
raw item carries `calories_repaired` so the stored payload shows the figure was
adjusted rather than pretending the model produced it. Verified the client-side
`_calories_repaired` flag cannot reach storage either way: `_sanitize_items`
whitelists keys for `meal_items`, and `raw_json` is written from the raw dict.

Proof the phantom error is gone: `prediction_from_raw` → **predicted=34.0**, actual
41, `pred_source='model'`, multiplier 1.00x. Had reconciliation not run, this row
would have recorded predicted=10.

Two test-harness dead ends that were **not** bugs, documented so the next reader
does not chase them:
- A PATCH with `provider:'gemini'` records 0 corrections on a throwaway server
  because the gate checks provider against **configured** providers, and that
  server has no keys. Correct behaviour.
- `provider:'stub'` records 0 corrections **by explicit design** —
  `record_correction` rejects `("", "stub")`, since offline placeholder output is
  not real model error. Correct behaviour. Verifying the fix therefore needs the
  unit-level test with a real provider name, which is what settles it.

**Production implication, and it is the interesting one:** all 418 meals have
`provider=''` and all 187 `estimates` rows are tagged `saved_estimate`. So the
calibration loop has **never once learned from true model error** — it has been
learning from *what the user typed*, which is exactly the failure mode
`record_correction`'s docstring warns about (100→150→225 inflation). Not a bug and
not fixable by migration: the history simply wasn't captured. It resolves going
forward for meals saved after the cache clears. **The calibration numbers shown in
Settings are therefore built on a weaker signal than the label implies** — worth
knowing before trusting an auto-target derived from them.

**Deployed 2026-12-01 22:21 UTC** as `9a2a864`, published **1.0.5**, CI
46758668781 success (23s). Server-only change → shell cache version left at v39
deliberately (no client change to evict). Remote artifact byte-size matched before
`stop`; extract + import verified before `start`, with `systemctl start` on the
rollback path — the pattern that fixed the 1.0.4 outage. DB backed up via sqlite
`backup()`; rows unchanged, `integrity_check` ok, `.env` still `3beeed6d…`.
`/version` → `1.0.5 · 9a2a864`; **five deploys, still no tag, still no
`release.sh`.**

Verified against shipped bytes: 55 repair checks + 185 browser checks, 0 failed,
no JS errors. Local: estimate_repair 55/0 (11 new); api 234; browser_check 185/0;
verify_add_food_flow 12/12; adaptive 53; icons 63; foods 41; providers 55; jev 21;
photos 11; schema_migrate 10; auth_state 10/10; appjs_guard 11; scope scan 0.

## Version control hygiene: tags 1.0.1–1.0.5 and PROGRESS.md brought in (2026-12-01)

Closed the two gaps flagged after the 1.0.5 deploy.

**Tags.** Today shipped five releases with no tags; only `v1.0.0` existed, so
"1.0.5" existed only in a hand-written `BUILD.json` on the server and could not be
rolled back to or diffed. Annotated tags now point at the exact deployed commits:
`1.0.1`→`c4f23ef`, `1.0.2`→`873aa13`, `1.0.3`→`703f550`, `1.0.4`→`2cff9fc`,
`1.0.5`→`9a2a864`.

**Bare `1.0.x`, not `v1.0.x`** — deliberate, and not a style preference.
`deploy/release.sh` writes `"version": "${TAG}"` straight into BUILD.json, and
`server._git_stamp()` does `desc.lstrip("v")`; `/version` already publishes
`"1.0.5"` with no `v`. Tagging `v1.0.5` would have made `git describe` and the
published version disagree. Verified against the deployed commit:
`git describe --tags 9a2a864` → `1.0.5`, matching what the site reports. `v1.0.0`
predates that convention and is left alone; new tags follow the code, not the
older tag.

**PROGRESS.md** was at the workspace root, which is not a git repo — so ~86 KB of
diagnosis, the psyllium label evidence, and every lesson above lived on one Mac
with no history and no backup. Moved into the repo and committed (`ad4cb1d`),
contents unchanged, initial commit of the file. Checked `.md/.py/.mjs/.sh/.yml`
for references to the old path: none. A clone now carries the state memo, which is
the point of a state memo.

**Caveat to keep, not hide:** this makes git *consistent* with what shipped; it
does not make the releases `release.sh` artifacts. They were hand-stamped rsyncs,
and `/version`'s `source: "release"` on 1.0.1–1.0.5 claims a provenance it did not
actually go through. The tags now make each one reproducible — `deploy/release.sh
1.0.6` from here is the normal path — but the past five stamps were not produced
that way. Next release should go through `release.sh` so the label stops being
aspirational.

**Suite re-verified after the move** (docs-only change, checked anyway):
estimate_repair 55/0, browser_check 185/0 with no JS errors, verify_add_food_flow
12/12, api 234, appjs_guard 11, scope scan 0, adaptive 53, icons 63, foods 41,
providers 55, jev 21, photos 11, schema_migrate 10, auth_state 10/10. CI
46759990519 success. Live app healthy at 1.0.5, untouched by this change.

One test-run false alarm worth noting: `browser_check` reported `ok=0` because my
`pkill -f "server.py --port 8"` pattern also killed the just-started server, and a
leftover polluted instance answered instead — the suite's own "refusing to run: not
an empty throwaway server" guard caught it. That guard earning its keep is the
lesson; the sloppy pkill pattern is the mistake to avoid.

**Still open, unchanged:** the 19 psyllium rows are unmigrated and their chip still
replays 10 kcal until that food is re-reviewed and saved once; wide-viewport sheet
clipping; and no deploy is tagged.

## Calibration was training on the user's edits; psyllium rows migrated; Date/Time were never styled (2026-12-01): deployed as 1.0.6

All three items from the "what's next?" review, done in one pass. Deployed as
`5a63e45` / **1.0.6**, CI 46765028184 success.

**1. The calibrator was learning from the wrong thing, and it was live.**
`record_correction` fell back to the saved-as-logged value when no raw estimate
existed, tagged it `saved_estimate`, and *trained on it* -- contradicting its own
docstring, which exists to stop the `100->150->225` multiplier-inflation loop.
Measuring a later edit against the user's earlier value is exactly that loop, and
it fed itself: a calibrated estimate gets saved and becomes the next baseline.

Measured on production: **187/187 estimate rows were `saved_estimate` (100%)**, 30
of 53 calorie corrections >25% off, and the resulting multipliers were actively
scaling estimates -- `other 1.197`, `produce 0.921`, `starch 1.049`,
`protein_plain 1.059`. Shrinkage `n/(n+5)` was extending ~55% trust to that.

Now: nothing recorded without a real prediction; `calibration_multipliers` and
`accuracy_summary` filter to `pred_source='model'`. Multipliers on real data after:
`{}`. `accuracy_summary` mattered as much as the multiplier -- it drives the **UI
trust badge**, which was showing ~35% "estimator error" that actually described how
the user types. The badge already has a proper `n=0` empty state, so it now says
"no corrections yet" instead of a confident wrong number. Rows excluded, not
deleted: reversible.

Two probe outcomes that are **correct behaviour, do not re-investigate**: `stub`
provider records nothing (offline placeholders aren't model error, excluded
explicitly), and a provider name not *configured* on that server records nothing.
So the fix can only be verified at unit level with a real provider name -- which is
what does verify it.

**2. Psyllium migration applied** (`tools/fix_psyllium_calories.py`, dry-run by
default): 18 rows, 217 -> 745 kcal (+528), `meal.total == SUM(items)` verified with
0 violations, `integrity_check` ok, all row counts unchanged, pre-migration sqlite
`backup()` taken first. **The chip is the point** -- `GET_quick_foods` reads the
latest stored row, so this is what stops one-tap re-log inserting 10 kcal; it now
reports **35**.

Widening the deficit bound to catch two small `6 g` rows made the signature match
**30 Sunfiber rows (7g carbs, 7g fibre, 0 kcal -- all legitimately zero-calorie)**,
inventing 28 kcal for each. Caught by dry-run before apply, so the narrow bound
stays and those two rows remain ~12 kcal low. A small portion of genuinely
zero-calorie fibre is **not** distinguishable from mispriced fibre by proportion
alone -- which is why the name filter and the mandatory dry run are both
load-bearing, not belt-and-braces.

**3. Date/Time were never styled -- and the filed diagnosis was wrong.** The shared
input rule lists `number/text/password/select`; `date`/`time` are absent, so the
review sheet rendered bare native controls: **114x23 at 12px** next to a 44px/15px
description field, inside a 279px cell with 165px empty. **Identical at 1440px and
390px** -- never a wide-screen problem. Now 279x46/15px at both.

Two fake bugs I had to disprove first, both **harness artifacts**: a CDP probe
reported "37 clipped controls, 395px scrollbar gutter" -- 395px is not a real gutter
and contradicted the sheet's own geometry; it was stale layout from
`Emulation.setDeviceMetricsOverride`. Re-measured at real OS window sizes (1440/900/
390) the sheet reports `overflowX: 0`, zero clipped. Then `elementFromPoint` seemed
to show content painting over the sticky Save button, suggesting a transparent
background -- the probe was landing in the deliberate 14px fade zone; probing
+2..+42px showed it topmost across all 44px. **This is now the third time
`Emulation.setDeviceMetricsOverride` produced a fake layout bug in this app.** Use
`--window-size` for layout assertions. The real defect was in the stylesheet the
whole time.

Tests: suite 185 -> **188** (+3 date/time, all relative -- height vs the description
field, font size, width vs its own grid cell -- so they hold at any viewport and
specifically fail the fixed native width; non-vacuity reproduces `h=23/12px/w=114`),
adaptive 53 -> **57** (no-prediction and zero-prediction record nothing; legacy rows
don't move multipliers). **Two pre-existing api calibration tests had to start
sending `raw`**: they were passing *only via the fallback*, i.e. asserting the
poisoned behaviour while appearing to test the real path -- a test that green-lights
a bug is worse than no test.

**Production data is not in git.** The migration mutated the live DB *before* the
code deploy, so this deploy's ordering mattered: code from `HEAD`, data migrated
separately, backups at both steps. Newest row is a real user entry ("One green
kiwi", 22:50 UTC) -- `meals 418->419` was the user logging food, not corruption.
Confirmed: `integrity_check` ok, `.env` still `3beeed6d…`, 0 tracebacks.

Verified against shipped bytes: browser **188/0** no JS errors, api **234**,
adaptive **57**, estimate_repair **55**, add-food flow 12/12. One false alarm worth
keeping: fetching production code into `/tmp` for testing gave 2 `/version`
failures -- `BUILD.json` exists only on the server and my `tar` omitted it. The
suite was right; my extraction was wrong. Re-extracted with `BUILD.json` -> 234/0.

**Still open:** two `6 g` psyllium rows ~12 kcal low (needs a per-row judgement, not
a rule that endangers sunfiber); calibration is now *quiet* rather than wrong and
needs new model-sourced corrections to rebuild real multipliers; and the recurring
pkill pattern that keeps killing the test server mid-run (the suite's
"not an empty throwaway server" guard has now caught it three times -- keep it).

## Review fixes (2026-12-16)

- Backend fixes applied: adaptive intake window now uses the same dates as the
  weight slope and holds on a stale latest weigh-in; intake coverage is capped
  at 1.0; macro targets fit the calorie target; calibration baseline is the
  normalized item sum, not raw model totals; `raw_json` is stored in full;
  repairs follow the original raw item index; fiber is clamped to carbs and
  scales during calibration; JSON export includes items and `raw_json`; Jev
  crosscheck uses the correct settings variable; provider keys do not follow a
  changed base URL; HTTPS detection checks real TLS and proxy headers; provider
  reads are bounded; weight units are validated; future weights are excluded
  from current views; non-object JSON returns 400; PATCH date responses
  summarize the new date; Gemini 405 fallback is live; food canonicalization
  handles fractions and hyphenated phrases; strict-mode data ownership is fixed.
- Frontend fixes applied: fiber is preserved when editing a no-component meal;
  clearing all components sends `items: []` and keeps manual totals; the
  manual-total summary follows the inputs and component totals are read-only;
  new blank components start manual; "Choose different photo" is wired; the
  photo budget covers the whole request; manual entry resets fiber; settings
  edits survive unit changes and in-place refreshes; fixed mode shows the
  active target; the adaptive countdown uses the real gates; sheets are modal
  dialogs with focus entry, a Tab trap, Escape close, focus restore, and an
  inert background; pinch zoom is enabled; the hidden date input is out of the
  tab order while the date title is keyboard-activatable; calibration scales
  and clamps fiber; remaining mode shows overage; refresh requests are
  sequenced; carbs clamping syncs the fiber input; accessibility labels and
  live regions were added; the service worker skips redirect caching,
  precaches app assets, and matches versioned assets with `ignoreSearch`.
- Final tests: adaptive 64, foods 43, estimate_repair 58, API 247, providers
  55, Jev 21, schema 10, photos 11, auth_state 10, auth 52, auth_race 7, icons
  63, appjs_guard 11, release_script 25, browser 215 ok / 0 FAIL, add-food
  flow verified, scope scan 0 findings.
- Deployment note: the active manual tar extract-over procedure keeps
  `/opt/macrolog/data`. `deploy/release.sh` now updates code in place with
  rsync, excluding `data/`, `.env`, `.venv`, and `tls/`, and keeps a code-only
  backup for rollback. Simulated success and rollback paths locally; data and
  directory inodes stayed in place.
- Deployed as 1.0.7 on 2026-12-17 via `deploy/release.sh`; public `/version`
  reports commit `b7a49a6`. LXC DB integrity check passed; pre-deploy code and
  DB backups are in `/root`.
