"""Static guards for static/app.js, checked with a real JS parser.

Why this file exists: two shipped regressions were plain ReferenceErrors in
`static/app.js`, in code with no build step and no linter to catch them.

  * `openReview` read a bare `estimate`, but that parameter is destructured to
    `estimateIn`. openReview threw on every call. The visible symptom was far
    from the cause: tapping a Frequently-logged chip closed the Add sheet and
    dropped the user back on the day view, so it looked like add-food was
    broken rather than like a missing name.
  * `saveReview` read `editingId` above its own `const` declaration, so every
    Save threw "Cannot access 'editingId' before initialization" — the primary
    button on the review sheet did nothing.

Both abort a UI flow with no toast and no server error, so they are invisible
to the Python API suite. A browser run is the only other thing that notices,
and only when a check uses real input on that exact path. This guard catches
the whole class in well under a second, with no allowlist: tools/scope_scan.mjs
resolves names the way the engine does, so it reports the bugs and stays quiet
on the safe patterns (a module-level `const` helper used by a function defined
above it, deferred callbacks, template literals).

The service-worker cache check is here too because it is the other half of
"fixed it, but users still see the bug".
"""
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
APP_JS = STATIC / "app.js"
SW_JS = STATIC / "sw.js"
SCANNER = ROOT / "tools" / "scope_scan.mjs"
SCANNER_TESTS = ROOT / "tests" / "scope_scan_test.mjs"

# The shell cache must move past the version that shipped the add-food
# regression, and past whatever is recorded here whenever the shell changes.
MIN_SHELL_VERSION = 36

PASS, FAIL = [], []


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(("  ok   " if cond else "  FAIL ") + name
          + (f"  [{detail}]" if detail and not cond else ""))


check("scope scanner exists", SCANNER.is_file(), str(SCANNER))
check("vendored JS parser exists",
      (ROOT / "tools" / "vendor" / "acorn" / "acorn.mjs").is_file(),
      "the guard must not depend on the network or an npm cache")

node = shutil.which("node")
check("node available for the JS scan", bool(node), "node not on PATH")

src = APP_JS.read_text(encoding="utf-8") if APP_JS.is_file() else ""

# --- the file the app actually ships must parse -----------------------------
check("app.js declares strict mode", "'use strict';" in src[:500])
if node:
    res = subprocess.run([node, "--check", str(APP_JS)], capture_output=True, text=True)
    check("app.js parses", res.returncode == 0, res.stderr.strip()[:300])

# --- the scanner itself must be trustworthy --------------------------------
# A guard nobody trusts gets switched off, so its own fixtures run first: they
# assert both that each ReferenceError class IS reported and that the safe
# idioms are NOT.
if node and SCANNER_TESTS.is_file():
    res = subprocess.run([node, str(SCANNER_TESTS)], capture_output=True, text=True)
    check("scope scanner behaves correctly on its own fixtures",
          res.returncode == 0,
          "\n".join(l for l in res.stdout.splitlines() if "FAIL" in l)[:400])

# --- the shipped client must resolve cleanly -------------------------------
if node:
    res = subprocess.run([node, str(SCANNER), str(APP_JS)], capture_output=True, text=True)
    if res.returncode == 3:
        check("scope scanner ran", False, res.stdout.strip()[:200])
    elif res.returncode == 2:
        check("app.js parses for the scope scan", False, res.stdout.strip()[:200])
    else:
        findings = [l for l in res.stdout.splitlines()
                    if re.match(r"(TDZ|unresolved|init-order)\s", l.strip())]
        check("app.js has no unresolved reference or temporal-dead-zone read",
              not findings, "; ".join(findings)[:600])

        # The exact regression this guard was written for, asserted by name so
        # that silencing the scan cannot quietly un-guard it.
        check("app.js does not reference a parameter that was destructured to an alias",
              "estimate" not in {
                  (re.match(r"\S+\s+(\S+)", f).group(1)) for f in findings},
              "openReview's `estimate` was renamed to `estimateIn` at the parameter")

# --- a stale shell cache means users keep the old, broken client -----------
sw = SW_JS.read_text(encoding="utf-8") if SW_JS.is_file() else ""
m = re.search(r"macrolog-shell-v(\d+)", sw)
check("service worker cache is versioned", bool(m), "no macrolog-shell-vN in sw.js")
if m:
    v = int(m.group(1))
    check(f"shell cache is at least v{MIN_SHELL_VERSION}",
          v >= MIN_SHELL_VERSION,
          f"found v{v}. Bump CACHE in static/sw.js whenever static/app.js, "
          f"app.css or index.html changes: a stale worker serves the old shell "
          f"and the fix never reaches the phone.")
check("service worker install survives a failed shell entry", "addAll(" not in sw,
      "install uses addAll(); one redirect can abort it")

print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
sys.exit(1 if FAIL else 0)
