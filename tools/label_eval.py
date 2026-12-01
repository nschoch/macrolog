#!/usr/bin/env python3
"""Score photo estimates against Nutrition Facts ground truth.

A packaged-food photo has a truth a plated meal does not: the panel states the
serving size and the macros, so an estimate can be graded instead of eyeballed.
This runs the app's meal prompt (or a candidate prompt from a file) against an
OpenAI-compatible endpoint and compares what came back with the label.

Usage:
  python3 tools/label_eval.py --manifest cases.json \
      --base-url http://YOUR_LLM_HOST:8082/v1 --model qwen3.8-flash-next \
      --api-key-env LOCAL_LLM_KEY --reps 2 --out results.json

  # grade a candidate prompt instead of the shipped one
  python3 tools/label_eval.py ... --prompt-file experiments/scratchpad.txt

Manifest format (photo paths resolve against the manifest's directory):
  {"cases": [
    {"id": "greek-yogurt",
     "photos": ["panels/yogurt.png"],
     "description": "1 cup",
     "truth": {"grams": 170, "calories": 100, "protein": 17,
               "carbs": 6, "fat": 0, "fiber": 0},
     "source": "label: 1 cup (170 g)"}
  ]}

Pair it with tools/make_label_fixtures.py for synthetic panels to smoke-test
the pipeline. Synthetic panels are easy; only real panels or weighed plates say
anything about accuracy.
"""
import argparse
import json
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from app import vision  # noqa: E402

MACROS = ("protein", "carbs", "fat", "fiber")


def totals(meal: dict) -> dict:
    """Sum the normalized per-item numbers, the way the app displays totals."""
    out = {"grams": 0.0, "calories": 0.0}
    out.update({k: 0.0 for k in MACROS})
    for it in meal.get("items") or []:
        out["grams"] += float(it.get("grams") or 0)
        out["calories"] += float(it.get("calories") or 0)
        for k in MACROS:
            out[k] += float(it.get(k) or 0)
    return out


def err(est: float, true: float) -> float:
    return (est - true) / true * 100.0 if true else 0.0


def per_100g(cals: float, grams: float) -> float:
    return cals / grams * 100.0 if grams else 0.0


def load_manifest(path: str) -> list[dict]:
    with open(path) as fh:
        doc = json.load(fh)
    base = os.path.dirname(os.path.abspath(path))
    cases = doc.get("cases") or []
    for case in cases:
        case["photos"] = [p if os.path.isabs(p) else os.path.join(base, p)
                          for p in case.get("photos") or []]
        missing = [p for p in case["photos"] if not os.path.exists(p)]
        if missing:
            raise SystemExit(f"{case.get('id')}: missing photo(s): {missing}")
        if not case.get("truth"):
            raise SystemExit(f"{case.get('id')}: needs a truth block")
    return cases


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--api-key-env", default="LOCAL_LLM_KEY",
                    help="env var holding the API key (default LOCAL_LLM_KEY)")
    ap.add_argument("--api-key", default="", help="API key inline (avoid: shows in ps)")
    ap.add_argument("--prompt-file", default="",
                    help="candidate prompt to grade instead of the app's MEAL_PROMPT")
    ap.add_argument("--reps", type=int, default=1)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    key = args.api_key or os.environ.get(args.api_key_env, "")
    if not key:
        raise SystemExit(f"no API key: set ${args.api_key_env} or pass --api-key")
    prompt = vision.MEAL_PROMPT
    label = "app"
    if args.prompt_file:
        with open(args.prompt_file) as fh:
            prompt = fh.read()
        label = os.path.basename(args.prompt_file)
    cases = load_manifest(args.manifest)
    provider = vision.OpenAICompatProvider(
        {"kind": "custom", "base_url": args.base_url, "model": args.model,
         "api_key": key, "enabled": True}, "custom")

    rows = []
    print(f"prompt: {label}  ({len(prompt)} chars)  model: {args.model}")
    print(f"{'case':22} {'rep':>3}  {'grams':>13} {'kcal':>13} {'kcal/100g':>15} {'secs':>5}  err")
    for case in cases:
        truth = case["truth"]
        for rep in range(1, args.reps + 1):
            vision.MEAL_PROMPT = prompt
            started = time.time()
            try:
                raw = provider.estimate_meal(case["photos"], case.get("description"))
                meal = vision.normalize(raw)
            except Exception as exc:   # a provider failure is a data point, not a crash
                print(f"{case['id']:22} {rep:>3}  ERROR {type(exc).__name__}: {str(exc)[:80]}")
                rows.append({"case": case["id"], "rep": rep,
                             "error": f"{type(exc).__name__}: {exc}"})
                continue
            elapsed = time.time() - started
            est = totals(meal)
            tb = per_100g(truth["calories"], truth["grams"])
            got = {"grams": est["grams"], "calories": est["calories"],
                   "kcal_per_100g": per_100g(est["calories"], est["grams"]),
                   "seconds": elapsed}
            got.update({k: est[k] for k in MACROS})
            print(f"{case['id']:22} {rep:>3}  "
                  f"{est['grams']:6.0f}/{truth['grams']:<6.0f} "
                  f"{est['calories']:6.0f}/{truth['calories']:<6.0f} "
                  f"{got['kcal_per_100g']:6.0f}/{tb:<8.0f} {elapsed:5.1f}  "
                  f"kcal {err(est['calories'], truth['calories']):+6.1f}%  "
                  f"g {err(est['grams'], truth['grams']):+6.1f}%")
            rows.append({"case": case["id"], "rep": rep, "estimate": got,
                         "truth": truth,
                         "kcal_err_pct": err(est["calories"], truth["calories"]),
                         "grams_err_pct": err(est["grams"], truth["grams"]),
                         "kcal_per_100g_err_pct": err(got["kcal_per_100g"], tb),
                         "items": meal.get("items")})

    ok = [r for r in rows if "error" not in r]
    print("\nsummary (mean absolute error)")
    if ok:
        m = lambda f: sum(abs(r[f]) for r in ok) / len(ok)  # noqa: E731
        print(f"  n={len(ok)}  grams {m('grams_err_pct'):5.1f}%  "
              f"kcal {m('kcal_err_pct'):5.1f}%  kcal/100g {m('kcal_per_100g_err_pct'):5.1f}%  "
              f"mean {sum(r['estimate']['seconds'] for r in ok)/len(ok):4.1f}s"
              + (f"  ({len(rows)-len(ok)} provider errors)" if len(rows) > len(ok) else ""))
    else:
        print(f"  no successful runs ({len(rows)} errors)")

    if args.out:
        with open(args.out, "w") as fh:
            json.dump({"model": args.model, "base_url": args.base_url,
                       "manifest": os.path.abspath(args.manifest),
                       "prompt": label, "rows": rows}, fh, indent=2)
        print(f"\nwrote {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
