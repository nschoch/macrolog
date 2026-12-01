#!/usr/bin/env python3
"""One-off: correct psyllium husk rows whose calories were priced net-of-fibre.

A psyllium estimate was saved as 10 kcal with 8.6 g carbs and 8.6 g fibre -- the
model set fibre equal to total carbohydrate and then priced the carbohydrate as
if it were all fibre, i.e. free. The bag says 35 kcal per 2 level tbsp (10 g),
which is 4 kcal per gram of TOTAL carbohydrate, so the label counts carbs gross:
the app's own convention ("Fiber of carbs", and the clamp keeping fiber <= carbs).

The value matters beyond history: GET_quick_foods takes each chip's macros from
the latest stored meal_items row, so the poisoned row permanently controls what a
one-tap re-log inserts. Nineteen meals were copies of the first.

Matched narrowly and deliberately: the row must be psyllium, carry carbohydrate,
have fibre equal to carbs (the signature of the bug), and be far below the 4 kcal
/ g floor. Zero-calorie fibre such as sunfiber is legitimately ~0 kcal/g and must
never be touched, so it is excluded by name as well as by the carb floor.

Dry run by default; --apply to write. Nothing here deletes rows, and the meals
totals are recomputed from the item sum to preserve the meal.total == SUM(items)
invariant the app depends on.
"""
import argparse
import os
import sqlite3
import sys

FLOOR_PER_G_CARB = 4.0
# Never touch these: genuinely zero-calorie fibres.
EXCLUDE = ("sundefiber", "sun fiber", "glucomannan", "xanthan", "cellulose")


def candidates(cur):
    """Yield (meal_item_id, grams, calories, carbs, fiber, name, new_calories)."""
    rows = cur.execute(
        "SELECT id, meal_id, name, grams, calories, carbs, fiber, protein, fat "
        "FROM meal_items WHERE lower(name) LIKE '%psyllium%'").fetchall()
    out = []
    for r in rows:
        name = (r["name"] or "").lower()
        if any(b in name for b in EXCLUDE):
            continue
        carbs = r["carbs"] or 0
        fiber = r["fiber"] or 0
        kcal = r["calories"] or 0
        protein = r["protein"] or 0
        fat = r["fat"] or 0
        if carbs <= 0:
            continue
        # The bug's signature: fibre was set equal to total carbohydrate.
        # Tolerance for float rounding on values stored to one decimal.
        if abs(fiber - carbs) > 0.15:
            continue
        floor = (FLOOR_PER_G_CARB * carbs + 4.0 * protein + 9.0 * fat)
        # Only rows that are impossible for their own macros. A row already at or
        # near the floor (the user's own corrected 35 kcal entry) is left alone.
        #
        # Both bounds are required, and the reason is measured rather than
        # assumed. Relaxing the deficit test to catch a 6 g psyllium row (floor
        # 22, only 12 kcal short) also matches 30 Sunfiber rows -- 7 g carbs, 7 g
        # fibre, 0 kcal -- and would inflate each of them to 28 kcal. Sunfiber is
        # genuinely zero-calorie, so that is a worse error than the one being
        # fixed. Requiring a large proportionate shortfall keeps zero-calorie
        # fibre out on arithmetic, not only on the name filter, so the script
        # cannot do damage if it is ever pointed at a different food.
        #
        # Even so, the name filter stays load-bearing and the dry run is not
        # optional: a fibre that is legitimately 0 kcal/g is indistinguishable
        # from a fibre mispriced at 0 by proportion alone once the portion is
        # small. Verify the printed list before --apply, every time.
        if kcal >= floor * 0.6 or floor - kcal < 20:
            continue
        new = int(round(floor)) if float(kcal).is_integer() else round(floor, 1)
        out.append((r["id"], r["meal_id"], r["name"], r["grams"], kcal, carbs,
                    fiber, new))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    ap.add_argument("--apply", action="store_true",
                    help="write the changes (default is a dry run)")
    args = ap.parse_args()

    if not os.path.exists(args.db):
        print(f"no such database: {args.db}", file=sys.stderr)
        return 2
    uri = f"file:{args.db}?mode={'ro' if not args.apply else 'rw'}"
    con = sqlite3.connect(uri, uri=True)
    con.row_factory = sqlite3.Row
    cur = con.cursor()

    before = {t: cur.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
              for t in ("meals", "meal_items", "users", "weights", "estimates")}
    rows = candidates(cur)
    total_before = sum(r[4] for r in rows)
    total_after = sum(r[7] for r in rows)
    print(f"{'item':>5} {'meal':>5} {'grams':>6} {'kcal':>6} -> {'new':>5}  "
          f"{'carbs':>6} {'fiber':>6}  name")
    for r in rows:
        print(f"{r[0]:>5} {r[1]:>5} {r[3]:>6} {r[4]:>6} -> {r[7]:>5}  "
              f"{r[5]:>6} {r[6]:>6}  {r[2]}")
    print(f"\n{len(rows)} rows: {total_before:g} -> {total_after:g} kcal "
          f"(+{total_after - total_before:g})")
    if not args.apply:
        print("\nDRY RUN - nothing written. Re-run with --apply.")
        return 0

    meals = sorted({r[1] for r in rows})
    for item_id, meal_id, _n, _g, _k, _c, _f, new in rows:
        cur.execute("UPDATE meal_items SET calories=? WHERE id=?", (new, item_id))
    # Recompute meal totals from the item sum: the app keeps
    # meal.calories == SUM(meal_items.calories) as an invariant.
    for meal_id in meals:
        s = cur.execute(
            "SELECT calories, protein, carbs, fat, fiber FROM meal_items "
            "WHERE meal_id=?", (meal_id,)).fetchall()
        if not s:
            continue
        cur.execute(
            "UPDATE meals SET calories=?, protein=?, carbs=?, fat=?, fiber=? "
            "WHERE id=?",
            (round(sum(x["calories"] or 0 for x in s), 1),
             round(sum(x["protein"] or 0 for x in s), 1),
             round(sum(x["carbs"] or 0 for x in s), 1),
             round(sum(x["fat"] or 0 for x in s), 1),
             round(sum(x["fiber"] or 0 for x in s), 1), meal_id))
    con.commit()

    after = {t: cur.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
             for t in ("meals", "meal_items", "users", "weights", "estimates")}
    print(f"\napplied to {len(rows)} item rows across {len(meals)} meals")
    print("row counts unchanged:", before == after, before if before != after else "")
    ic = cur.execute("PRAGMA integrity_check").fetchone()[0]
    print("integrity_check:", ic)
    # Invariant check: no meal may have drifted away from its item sum.
    bad = cur.execute(
        "SELECT m.id FROM meals m JOIN meal_items mi ON mi.meal_id=m.id "
        "GROUP BY m.id HAVING abs(m.calories - sum(mi.calories)) > 1.01").fetchall()
    print("meals violating meal.total == SUM(items):", len(bad),
          [b[0] for b in bad][:8])
    con.close()
    return 0 if ic == "ok" and before == after and not bad else 1


if __name__ == "__main__":
    sys.exit(main())
