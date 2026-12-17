#!/usr/bin/env python3
"""Unit tests for estimate calorie repair and the gross-carb pricing rule.

Background: a psyllium husk photo estimate came back as 10 kcal with 8.6 g
carbs and 8.6 g fibre. The model set fibre equal to total carbohydrate and then
priced the carbohydrate as if it were all fibre, i.e. free. The bag says 35 kcal
per 10 g serving. The reviewed value becomes the quick-log chip template and
every later one-tap re-log replays it verbatim with no model involved, so one
bad estimate poisons a food permanently -- 19 psyllium entries were copies of
the first.

Run: python3 tests/estimate_repair_test.py
Exit 0 = every check passed.
"""
import importlib.util
import math
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

_spec = importlib.util.spec_from_file_location("macrolog_server",
                                              os.path.join(ROOT, "server.py"))
server = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(server)

PASS, FAIL = [], []


def check(name, ok, detail=""):
    print(f"  {'ok  ' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail else ""))
    (PASS if ok else FAIL).append(name)


def repair(calories, protein=0, carbs=0, fat=0, fiber=0, grams=10, name="test"):
    """Return the item's calorie value after the repair ran.

    Falls back to an explicit sentinel if the repair leaves the key missing, so
    a broken implementation shows up as a readable FAIL instead of a TypeError
    partway through the file -- which would otherwise hide every check after it.
    """
    item = {"name": name, "grams": grams, "calories": calories, "protein": protein,
            "carbs": carbs, "fat": fat, "fiber": fiber}
    server._repair_estimate_calories(item)
    return item.get("calories", "<key removed>")


def _safe_genericize(meal):
    """Return True if _genericize_estimate survives this payload."""
    try:
        server._genericize_estimate(meal)
        return True
    except Exception:  # noqa: BLE001
        return False


def num(v):
    """Coerce a repair result to float for comparisons, or -1 for a value that
    was never a usable number. Checks compare through this so a repair that
    leaves a value untouched-as-None reports a FAIL instead of raising a
    TypeError and hiding every check that follows it."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return -1.0
    return -1.0 if f != f else f


print("estimate calorie repair")

# --- the reported bug -----------------------------------------------------
# 10 kcal with 8.6 g carbs is impossible: 8.6 g of carbohydrate is at least
# 34 kcal. The label says 35, so the repaired figure should land on it.
out = repair(10, carbs=8.6, fiber=8.6)
check("psyllium estimate 10 kcal / 8.6 g carbs is raised to the macro floor",
      num(out) == 34, f"got {out}")
check("repaired psyllium value is within 2 kcal of the printed label (35)",
      abs(out - 35) <= 2, f"got {out}")
out2 = repair(20, carbs=17.2, fiber=17.2)
check("a double serving is repaired too", num(out2) == 69, f"got {out2}")
out3 = repair(11, carbs=9.5, fiber=9.5)
check("the 11 kcal / 9.5 g variant is repaired", num(out3) == 38, f"got {out3}")

# --- must never invent calories where none belong -------------------------
# Genuinely zero-calorie fibre. The floor is what protects these: sunfiber is
# legitimately ~0 kcal/g and inflating it would be a worse error than the one
# being fixed.
check("sundefiber at 0 kcal stays 0 (floor does not clear)",
      repair(0, carbs=5, fiber=5) == 0)
check("a 7 g zero-calorie fibre row stays 0", repair(0, carbs=7, fiber=7) == 0)
check("zero-calorie supplement with no carbs stays 0", repair(0) == 0)
check("black coffee stays 2 kcal", repair(2) == 2)

# --- ordinary foods must be untouched ------------------------------------
ordinary = [
    ("oats 40 g", 150, 5, 27, 3, 4),
    ("mixed meal", 620, 45, 70, 18, 9),
    ("banana", 82, 1, 21, 0, 3),
    ("greek yogurt", 120, 17, 6, 3, 0),
    ("honest high-fibre beans", 240, 15, 45, 1, 15),
    ("cooked carrots", 25, 0.6, 6.5, 0.2, 2),
    ("cooked peas", 28, 2.5, 5, 0.2, 2),
    ("kimchi", 30, 1.5, 5, 0.5, 2),
    ("cabbage", 25, 1.3, 6, 0.1, 2),
    ("broccoli", 24, 2, 5, 0.3, 2.6),
    ("cauliflower", 25.2, 2, 5, 0.3, 2),
    ("brazil nuts 6 g", 39.4, 1.4, 1.3, 3.7, 0.7),
    ("date", 42, 0.4, 11, 0, 1),
    ("sour cream", 20, 0.5, 0.5, 2, 0),
    ("psyllium already corrected", 35, 0, 8, 0, 7),
]
for label, kcal, p, c, f, fib in ordinary:
    got = repair(kcal, protein=p, carbs=c, fat=f, fiber=fib)
    check(f"untouched: {label}", got == kcal, f"{kcal} -> {got}")

# --- arithmetic and robustness -------------------------------------------
check("repairs to 4*carbs + 4*protein + 9*fat when fat/protein present",
      repair(10.0, protein=10, carbs=40, fat=5) == 245.0)
nan_out = repair(float("nan"), carbs=20)
check("a NaN calorie value is left alone, not replaced with a number",
      isinstance(nan_out, float) and math.isnan(nan_out), f"got {nan_out!r}")
check("negative calories are left alone (rejected elsewhere with its own message)",
      repair(-5, carbs=20) == -5)
# Type is preserved so the estimate returned over JSON keeps the same shape it
# arrived with: 10 -> 34, not 10 -> 34.0.
check("an integer calorie figure repairs to an int",
      num(repair(10, carbs=8.6, fiber=8.6)) == 34 and isinstance(repair(10, carbs=8.6, fiber=8.6), int))
check("a float calorie figure repairs to a float",
      isinstance(repair(10.5, carbs=8.6, fiber=8.6), float))
check("numeric strings are coerced and repaired",
      num(repair("10", carbs="8.6", fiber="8.6")) == 34, repair("10", carbs="8.6", fiber="8.6"))
check("a non-numeric calorie value is left exactly as it is",
      repair("n/a", carbs=8.6, fiber=8.6) == "n/a")
check("non-numeric macros do not raise and change nothing",
      repair(10, carbs="x") == 10)
check("a missing calorie value is treated as 0 and repaired when macros demand it",
      num(repair(None, carbs=8.6, fiber=8.6)) > 30, repair(None, carbs=8.6, fiber=8.6))
check("values above the floor are never lowered",
      repair(500, carbs=20) == 500)
check("a tiny shortfall within tolerance is left alone (rounding drift)",
      repair(150, protein=5, carbs=27, fat=3, fiber=4) == 150)
# 29 vs floor 116 is a 87 kcal shortfall on a real carb load: repaired.
check("a severe shortfall on a normal carb load is repaired",
      num(repair(29, carbs=29)) > 100)
check("repair is idempotent (a repaired item is not raised again)",
      num(repair(repair(10, carbs=8.6, fiber=8.6), carbs=8.6, fiber=8.6))
      == num(repair(10, carbs=8.6, fiber=8.6)))
# --- the repair only touches calories, never a macro ---------------------
item = {"name": "Psyllium husks", "grams": 10, "calories": 10, "protein": 0,
        "carbs": 8.6, "fat": 0, "fiber": 8.6}
server._repair_estimate_calories(item)
check("repair changes calories only; macros and grams are preserved",
      item["carbs"] == 8.6 and item["fiber"] == 8.6 and item["grams"] == 10
      and item["protein"] == 0 and item["fat"] == 0, item)

# --- prompt guidance states the pricing convention -----------------------
with open(os.path.join(ROOT, "app", "vision.py"), encoding="utf-8") as fh:
    prompts = fh.read()
check("all three prompts state that carbs are priced gross",
      prompts.count("price carbs GROSS") == 3,
      f"found {prompts.count('price carbs GROSS')}")
check("prompt gives the psyllium case as an explicit worked example",
      "never 10" in prompts)
check("prompt still states fiber is a subset of carbs",
      prompts.count('NUMBER WITHIN the carb figure') == 3)

# --- genericize applies the repair on every estimate path ----------------
meal = {"items": [{"name": "Psyllium Husks Powder", "grams": 10, "calories": 10,
                   "protein": 0, "carbs": 8.6, "fat": 0, "fiber": 8.6}],
        "calories": 10}
out_meal = server._genericize_estimate(meal)
check("_genericize_estimate applies the repair (covers photo, meal and text paths)",
      out_meal["items"][0]["calories"] > 30, out_meal["items"][0])
check("_genericize_estimate still labels and details items",
      isinstance(out_meal["items"][0].get("detail"), str)
      and out_meal["items"][0].get("name"), out_meal["items"][0])
empty = server._genericize_estimate({"items": []})
check("an estimate with no items is returned unchanged", empty["items"] == [])
check("_genericize_estimate tolerates a meal with no items key",
      server._genericize_estimate({}) == {})


# --- the repair must not poison the calibration baseline ----------------
# raw_json is the calibrator's idea of the model's pre-calibration prediction.
# `_raw` is captured before the repair runs, so if the repair raised an item and
# raw kept the impossible number, the loop would measure a model error that never
# happened and derive a multiplier that shrinks every future estimate. A guard
# that feeds self-reinforcing miscalibration is worse than no guard.
from app import adaptive  # noqa: E402

raw = {"items": [{"name": "psyllium", "grams": 10, "calories": 10, "protein": 0,
                  "carbs": 8.6, "fat": 0, "fiber": 8.6}],
       "total_calories": 10, "total_protein": 0, "total_carbs": 8.6, "total_fat": 0}
meal = {"items": [dict(i) for i in raw["items"]], "calories": 10, "_raw": raw}
server._genericize_estimate(meal)
saved_cal = num(meal["items"][0]["calories"])
pred = adaptive.prediction_from_raw(raw)
check("a repaired estimate leaves no phantom calibration error",
      abs(num(pred["calories"]) - saved_cal) < 0.5,
      f"prediction {pred['calories']} vs saved {saved_cal}")
check("the implied calibration multiplier stays ~1.0 (no self-reinforcing drift)",
      saved_cal > 0 and 0.95 <= num(pred["calories"]) / saved_cal <= 1.05,
      f"{num(pred['calories']) / saved_cal:.2f}x")
check("the raw item value is reconciled to the repaired value",
      num(raw["items"][0]["calories"]) == saved_cal, raw["items"][0]["calories"])
check("the raw total is adjusted by the repair delta",
      num(raw["total_calories"]) == saved_cal, raw["total_calories"])
check("the repair is marked in the stored raw payload (provenance stays honest)",
      raw["items"][0].get("calories_repaired") is True, raw["items"][0])

# A meal with several items: only the impossible one is touched, and the raw
# totals stay internally consistent with the raw items.
raw2 = {"items": [{"name": "psyllium", "calories": 10, "carbs": 8.6, "protein": 0, "fat": 0},
                  {"name": "chicken", "calories": 330, "carbs": 0, "protein": 40, "fat": 15}],
        "total_calories": 340}
meal2 = {"items": [dict(i) for i in raw2["items"]], "_raw": raw2}
server._genericize_estimate(meal2)
check("only the impossible item is repaired in a multi-item meal",
      meal2["items"][1]["calories"] == 330 and num(meal2["items"][0]["calories"]) == 34,
      [i["calories"] for i in meal2["items"]])
check("raw totals absorb exactly the repair delta",
      num(raw2["total_calories"]) == 364, raw2["total_calories"])
check("an unrepaired item is not flagged in raw",
      "calories_repaired" not in raw2["items"][1], raw2["items"][1])

# No raw payload at all (editing, re-log, a provider that returned nothing).
try:
    server._genericize_estimate({"items": [{"name": "x", "calories": 10, "carbs": 8.6,
                                           "protein": 0, "fat": 0, "fiber": 8.6}]})
    ok_noraw = True
except Exception as exc:  # noqa: BLE001
    ok_noraw = False
check("a meal with no _raw payload repairs without crashing", ok_noraw)
check("a non-dict _raw payload does not crash the repair",
      _safe_genericize({"items": [{"name": "x", "calories": 10, "carbs": 8.6}],
                        "_raw": "not a dict"}))
check("raw whose item list is shorter than the meal does not crash",
      _safe_genericize({"items": [{"name": "x", "calories": 10, "carbs": 8.6},
                                  {"name": "y", "calories": 10, "carbs": 8.6}],
                        "_raw": {"items": [{"name": "x", "calories": 10}]}}))

# The calibration baseline is the normalized pre-calibration meal the user
# saw, not the model's untouched totals. For an itemized meal the review sheet
# shows the item sum, so that sum is the baseline.
raw3 = {"items": [{"name": "a", "calories": 600, "protein": 20, "carbs": 100,
                   "fat": 10, "fiber": 5}],
        "total_calories": 1000, "total_protein": 40, "total_carbs": 150,
        "total_fat": 30}
meal3 = {"items": [dict(i) for i in raw3["items"]], "calories": 1000,
         "protein": 40, "carbs": 150, "fat": 30, "_raw": raw3}
base = server._calibration_baseline(meal3)
check("calibration baseline uses the normalized item sum",
      base["total_calories"] == 600 and base["total_protein"] == 20
      and base["total_carbs"] == 100 and base["total_fat"] == 10,
      str(base))

# normalize() drops an empty-name item, so the normalized index no longer
# matches the raw index. The repair must follow the original raw item.
from app.vision import normalize  # noqa: E402

raw4 = {"items": [{"name": "", "calories": 0},
                  {"name": "psyllium", "calories": 10, "carbs": 8.6,
                   "protein": 0, "fat": 0}],
        "total_calories": 10}
meal4 = normalize(raw4)
meal4["_raw"] = raw4
server._genericize_estimate(meal4)
check("repair follows the original raw item after an empty-name item is dropped",
      num(raw4["items"][1]["calories"]) == num(meal4["items"][0]["calories"])
      and num(raw4["items"][0]["calories"]) == 0,
      str([i.get("calories") for i in raw4["items"]]))
check("the private raw index is removed before the estimate is returned",
      all("_raw_index" not in i for i in meal4["items"]), str(meal4["items"]))


print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
if FAIL:
    print("failed: " + ", ".join(FAIL))
sys.exit(1 if FAIL else 0)
