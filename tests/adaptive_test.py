#!/usr/bin/env python3
"""Regression tests for weight-trend smoothing and adaptive target safety.

Run: python3 tests/adaptive_test.py
"""
import os
import shutil
import sys
import tempfile
import time
from datetime import date, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from app.adaptive import (weight_trend, adapt_targets, bmr_from_formula,
                          food_group, record_correction, apply_calibration,
                          calibration_multipliers, prediction_from_raw,
                          accuracy_summary, macronutrient_targets,
                          CALORIE_TOLERANCE_KCAL)  # noqa: E402
from app.database import Database  # noqa: E402

PASS, FAIL = [], []
TODAY = date(2026, 10, 31)
OWNER = "test"


def check(name, ok, detail=""):
    print(f"  {'ok  ' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail else ""))
    (PASS if ok else FAIL).append(name)


def make_db():
    work = tempfile.mkdtemp(prefix="macrolog-adaptive-")
    return work, Database(os.path.join(work, "macrolog.sqlite"))


def add_meal_only(db, day, calories=2000, owner=OWNER):
    ts = int(time.time())
    db.add_meal(date=day.isoformat(), ts=ts, kind="lunch",
                description="test meal", calories=calories, protein=100,
                carbs=200, fat=60, fiber=20, confidence=0.8,
                photo_path=None, source="manual", provider="test",
                model="test", raw_json="{}", owner=owner)


def add_day(db, day, weight, calories=2000, owner=OWNER):
    ts = int(time.time())
    db.set_weight(day.isoformat(), ts, weight, owner)
    add_meal_only(db, day, calories, owner)


def base_settings(today=TODAY, target=2400):
    return {
        "sex": "male", "age": 35, "height_cm": 178, "activity_factor": 1.35,
        "weekly_rate_kg": -0.5, "starting_weight_kg": 80,
        "start_date": (today - timedelta(days=14)).isoformat(),
        "calorie_target": target, "auto_adapt": True,
        "calorie_target_locked": False, "target_adjusted_on": None,
    }


def history(db, days=15, weight_fn=lambda i: 80.0, calories=2000, owner=OWNER):
    for i in range(days):
        add_day(db, TODAY - timedelta(days=days - 1 - i), weight_fn(i), calories, owner)


def run_group():
    # ------------------------------------------------- calibration: group matching
    # Word-boundary matching replaced the old substring `k in text`, which let
    # "kale chips" match "ale" (alcohol) and "rice cake" match "cake" (sweets).
    # These pairs pin both directions: the fixed mis-buckets AND the prefix
    # stems that MUST keep matching their inflections.
    GROUP_CASES = [
        # fragments must never mis-bucket (old substring matching got these
        # wrong: "ale" inside "kale", bare "bar"):
        ("kale chips", "produce"),
        ("legal tender", "other"),
        ("bar food", "other"),
        # "eggplant" is its own produce key and word-boundary matching keeps
        # the protein stem "egg" from claiming it (the old code said protein):
        ("eggplant parmesan", "produce"),
        ("caesar salad", "produce"),
        # whole-word matching keeps "ale" out of "kale"; "caesar" is a bare
        # salad -> produce, but "chicken caesar salad" -> protein via "chicken"
        # (whole-word, protein is checked first in the pass):
        ("chicken caesar salad", "protein_plain"),
        # prefix stems must still catch inflections:
        ("strawberries", "produce"),
        ("grapes", "produce"),
        ("blueberry muffin", "produce"),  # fruit stem leads the head; accepted
        ("oatmeal", "starch"),
        ("scrambled eggs", "protein_plain"),
        ("brussels sprouts", "produce"),
        ("peanut butter", "oily_plant"),
        ("peanut", "oily_plant"),
        ("peas", "produce"),
        # untouched classics:
        ("chicken breast and rice", "protein_plain"),
        ("greek yogurt", "protein_plain"),
        ("sour beer", "alcohol"),
        ("plain", "other"),
        ("", "other"),
    ]
    for text, want in GROUP_CASES:
        got = food_group(text)
        check(f"food_group({text!r}) -> {want}", got == want, got)

    # Accepted residuals for a COARSE bias bucket (documented behaviour, not
    # bugs). Pin them so a future change is deliberate:
    #  - a stem key at the head lead-matches a longer word ("gin"->"ginger");
    #  - a fruit stem claims the head slot ("blueberry muffin");
    #  - a two-word phrase with no head key falls to first-listed whole-word
    #    match ("rice cake" -> sweets via "cake");
    #  - a fused word with no exact key is unclassified ("cheesecake").
    for text, note, allowed in [
            ("ginger tea", "stem lead-match at head", "alcohol"),
            ("rice cake", "no head key; first whole-word wins", "sweets"),
            ("cheesecake", "no exact key for fused word", "other")]:
        got = food_group(text)
        check(f"food_group({text!r}) {note}", got == allowed, got)

    # ------------------------------------- calibration: who trains the learner
    work, db = make_db()
    try:
        ts0 = 1_700_000_000

        def add_meal_row(mdb, *, provider, source="photo",
                         description="chicken breast", calories=500.0):
            return mdb.add_meal(
                date=TODAY.isoformat(), ts=ts0, kind="dinner",
                description=description, calories=calories, protein=40,
                carbs=50, fat=12, fiber=5, confidence=0.8, photo_path=None,
                source=source, provider=provider, model="m", raw_json="{}",
                owner=OWNER)

        def n_rows(mdb, mid):
            return mdb.one("SELECT COUNT(*) c FROM estimates WHERE meal_id=?",
                           (mid,))["c"]

        # `old` is the meal row as the PATCH handler passes it: macros AND the
        # server-managed provider are what gate the learner.
        def old_row(cal, provider):
            return {"calories": cal, "provider": provider}

        # a) hand-typed meals (no server-verified provider) never train it
        m = add_meal_row(db, provider="", source="manual")
        n = record_correction(db, m, old_row(500, ""), {"calories": 650}, ts0)
        check("manual meal records no correction",
              n == 0 and n_rows(db, m) == 0, str(n))

        # b) offline-stub placeholders never train it (not model output)
        m = add_meal_row(db, provider="stub")
        n = record_correction(db, m, old_row(500, "stub"), {"calories": 650}, ts0)
        check("stub estimate records no correction",
              n == 0 and n_rows(db, m) == 0, str(n))

        # c) a real model estimate records its FIRST edit
        m = add_meal_row(db, provider="openrouter")
        n = record_correction(db, m, old_row(500, "openrouter"),
                              {"calories": 650}, ts0,
                              prediction={"calories": 500.0, "protein": 40.0,
                                          "carbs": 60.0, "fat": 15.0})
        check("model estimate records first correction",
              n == 1 and n_rows(db, m) == 1, str(n))

        # d) second edit of the same meal must NOT train against the first
        #    edit's value (the 100->150->225 multiplier-inflation loop)
        n = record_correction(db, m, old_row(650, "openrouter"),
                              {"calories": 800}, ts0,
                              prediction={"calories": 500.0, "protein": 40.0,
                                          "carbs": 60.0, "fat": 15.0})
        check("second edit records no correction",
              n == 0 and n_rows(db, m) == 1, str(n))

        # e) a 200x "edit" is a typo, not a bias signal (mean-based multiplier
        #    bucket has no median protection)
        m = add_meal_row(db, provider="openrouter")
        n = record_correction(db, m, old_row(100, "openrouter"),
                              {"calories": 20000}, ts0)
        check("extreme correction is dropped",
              n == 0 and n_rows(db, m) == 0, str(n))

        # f) the group of the surviving pairs feeds the multiplier: three >1
        #    edits on plain chicken must lift protein_plain above 1.0
        for _ in range(3):
            m = add_meal_row(db, provider="openrouter")
            record_correction(db, m, old_row(500, "openrouter"),
                              {"calories": 600}, ts0,
                              prediction={"calories": 500.0, "protein": 40.0,
                                          "carbs": 60.0, "fat": 15.0})
        mult = calibration_multipliers(db, "calories", min_samples=3, owner=OWNER)
        check("multipliers learn from gated corrections",
              mult.get("protein_plain", 1.0) > 1.0, str(mult))
    finally:
        db.close()
        shutil.rmtree(work, ignore_errors=True)

    # ------------------------------------- calibration: items scale, totals hold
    # The old apply_calibration scaled only totals; the save path re-sums items
    # into the meal total, so the correction was silently discarded for every
    # itemized meal. Items must scale too, and SUM(items) must stay == totals
    # after calibration (the stored invariant).
    # Components supplied as the ONLY source (the common case): estimate
    # totals equal the item sum, so after calibration the invariant is exact.
    meal = {"description": "chicken breast with rice", "kind": "other",
            "calories": 540.0, "protein": 57.5, "carbs": 57.0, "fat": 6.5,
            "fiber": 1.0,
            "items": [
                {"name": "Chicken breast", "grams": 170, "calories": 280.0,
                 "protein": 52.0, "carbs": 0.0, "fat": 6.0, "fiber": 0.0},
                {"name": "Rice", "grams": 200, "calories": 260.0,
                 "protein": 5.5, "carbs": 57.0, "fat": 0.5, "fiber": 1.0},
            ]}
    mult = {"protein_plain": 1.3}
    adjusted, changed = apply_calibration(meal, mult)
    check("calibration reports it changed the meal", changed is True)
    check("calibration descriptor carries group and mult",
          adjusted.get("calibration") == {"group": "protein_plain", "mult": 1.3},
          str(adjusted.get("calibration")))
    items = adjusted.get("items") or []
    check("items are calibrated, not just totals",
          len(items) == 2 and items[0]["calories"] == 364.0, str(items))
    tot_items = {k: sum(i[k] for i in items)
                 for k in ("calories", "protein", "carbs", "fat")}
    check("SUM(items) == totals after calibration",
          all(abs(tot_items[k] - adjusted[k]) <= 0.1
              for k in ("calories", "protein", "carbs", "fat")),
          f"items={tot_items} totals={ {k: adjusted[k] for k in tot_items} }")
    check("calibration is idempotent-ish: input meal untouched",
          meal["items"][0]["calories"] == 280.0 and meal["calories"] == 540.0)
    check("fiber still a subset of scaled carbs",
          sum(i.get("fiber", 0) for i in items) <= adjusted["carbs"])
    same, changed2 = apply_calibration(meal, {"other": 1.3})
    check("no-op when the group has no multiplier",
          changed2 is False and same is meal)

    # When items don't sum to the flat totals (legacy/odd payloads), scaling
    # both consistently keeps the two views equally wrong instead of inventing
    # a fake correction -- and the invariant tolerance holds for the realistic
    # rounding-only case (items already sum to totals):
    m2 = {"description": "pasta", "kind": "other", "calories": 500.0,
          "protein": 20.0, "carbs": 80.0, "fat": 10.0, "fiber": 4.0,
          "items": [{"name": "Pasta", "grams": 200, "calories": 250.0,
                     "protein": 10.0, "carbs": 40.0, "fat": 5.0, "fiber": 2.0},
                    {"name": "Sauce", "grams": 120, "calories": 250.0,
                     "protein": 10.0, "carbs": 40.0, "fat": 5.0, "fiber": 2.0}]}
    a2, _ = apply_calibration(m2, {"starch": 1.356})
    t2 = sum(i["calories"] for i in a2["items"])
    check("sum invariant: |SUM(items)-total| <= CALORIE_TOLERANCE_KCAL",
          abs(t2 - a2["calories"]) <= CALORIE_TOLERANCE_KCAL,
          f"sum={t2} total={a2['calories']}")

    # ------------------------------- step 4: prediction_from_raw + pred_source
    raw = {"total_calories": 500.0, "total_protein": 40.0,
           "total_carbs": 60.0, "total_fat": 18.0, "confidence": 0.6,
           "items": [{"name": "Chicken", "calories": 300, "protein": 35,
                      "carbs": 0, "fat": 12}]}
    p = prediction_from_raw(raw)
    check("prediction_from_raw: model totals beat item sum",
          p == {"calories": 500.0, "protein": 40.0, "carbs": 60.0,
                "fat": 18.0}, str(p))
    p2 = prediction_from_raw({"items": [
        {"name": "A", "calories": 100, "protein": 10, "carbs": 20, "fat": 5},
        {"name": "B", "calories": 150, "protein": 5, "carbs": 30, "fat": 2}]})
    check("prediction_from_raw: derives from items when no totals",
          p2 == {"calories": 250.0, "protein": 15.0, "carbs": 50.0,
                 "fat": 7.0}, str(p2))
    check("prediction_from_raw: junk returns None",
          prediction_from_raw(None) is None
          and prediction_from_raw({}) is None
          and prediction_from_raw({"foo": "bar"}) is None)

    # pred_source tagging: a prediction given => 'model'; fall back => the
    # saved-as-logged values tagged 'saved_estimate'.
    work = tempfile.mkdtemp(prefix="macrolog_pred_")
    try:
        import json
        db = Database(os.path.join(work, "pred.db"))
        mid = db.add_meal(date="2026-06-01", ts=1000000, kind="lunch",
                          description="chicken rice", calories=650,
                          protein=58.5, carbs=91, fat=23.4, confidence=0.8,
                          photo_path=None, source="photo",
                          provider="openrouter", model="m",
                          raw_json=json.dumps(raw), owner=OWNER)
        n1 = record_correction(db, mid,
                               {"calories": 650, "protein": 58.5,
                                "carbs": 91, "fat": 23.4,
                                "provider": "openrouter"},
                               {"calories": 700, "protein": 62, "carbs": 95,
                                "fat": 25}, 123, prediction=p)
        row = db.one("SELECT predicted, pred_source FROM estimates "
                     "WHERE meal_id=? AND field='calories'", (mid,))
        check("prediction path records the MODEL number",
              n1 >= 1 and abs(row["predicted"] - 500.0) < 0.01, str(dict(row)))
        check("prediction path tags pred_source=model",
              row["pred_source"] == "model", row["pred_source"])
        mid2 = db.add_meal(date="2026-06-02", ts=1000000, kind="lunch",
                           description="pasta", calories=600, protein=30,
                           carbs=90, fat=15, confidence=0.8, photo_path=None,
                           source="photo", provider="openrouter",
                           model="m", raw_json="{}", owner=OWNER)
        n2 = record_correction(db, mid2,
                               {"calories": 600, "protein": 30, "carbs": 90,
                                "fat": 15, "provider": "openrouter"},
                               {"calories": 700, "protein": 35, "carbs": 95,
                                "fat": 18}, 123)
        row2 = db.one("SELECT predicted, pred_source FROM estimates "
                      "WHERE meal_id=? AND field='calories'", (mid2,))
        # No raw estimate means no model number to compare against. The old
        # behaviour recorded the user's previous value as if the model had
        # predicted it, which trained the loop on the user's edit history; 187
        # production rows were 100% that, with 30 of 53 calorie corrections over
        # 25% off. Recording nothing is the correct outcome.
        check("no prediction => nothing recorded (no fake model baseline)",
              n2 == 0 and row2 is None, f"n={n2} row={dict(row2) if row2 else None}")
        check("and it is not tagged saved_estimate",
              row2 is None or row2["pred_source"] != "saved_estimate")
        # An empty/zero prediction is treated as missing, not as "model said 0".
        mid3 = db.add_meal(date="2026-06-03", ts=1000000, kind="lunch",
                           description="soup", calories=300, protein=10,
                           carbs=40, fat=8, confidence=0.8, photo_path=None,
                           source="photo", provider="openrouter", model="m",
                           raw_json="{}", owner=OWNER)
        n3 = record_correction(db, mid3,
                               {"calories": 300, "provider": "openrouter"},
                               {"calories": 400}, 124,
                               prediction=prediction_from_raw({"items": []}))
        check("an unusable prediction (all zeros) records nothing either",
              n3 == 0, f"n={n3}")
        # Legacy saved_estimate rows must not move the multipliers: that is what
        # was silently scaling live estimates ("other" had drifted to 1.197).
        legacy_db = Database(os.path.join(work, "legacy.db"))
        lm = legacy_db.add_meal(date="2026-06-04", ts=1000000, kind="snack",
                                description="protein shake", calories=300,
                                protein=30, carbs=20, fat=5, confidence=0.8,
                                photo_path=None, source="photo",
                                provider="openrouter", model="m",
                                raw_json="{}", owner=OWNER)
        legacy_db.execute(
            "INSERT INTO estimates(meal_id,field,predicted,actual,abs_error,"
            "rel_error,logged_at,pred_source) VALUES(?,?,?,?,?,?,?,?)",
            (lm, "calories", 300.0, 600.0, 300.0, 1.0, 125, "saved_estimate"))
        legacy_db.execute(
            "INSERT INTO estimates(meal_id,field,predicted,actual,abs_error,"
            "rel_error,logged_at,pred_source) VALUES(?,?,?,?,?,?,?,?)",
            (lm, "calories", 300.0, 306.0, 6.0, 0.02, 126, "model"))
        mult = calibration_multipliers(legacy_db, "calories", min_samples=1,
                                       owner=OWNER)
        grp = food_group("protein shake snack")
        check("legacy saved_estimate rows are excluded from multipliers",
              abs(mult.get(grp, 1.0) - 1.02) < 0.05,
              f"group {grp} -> {mult.get(grp)} (2.0 would mean poison is in use)")
        acc = accuracy_summary(legacy_db, owner=OWNER)["calories"]
        check("accuracy badge ignores saved_estimate rows too",
              acc["n"] == 1 and abs(acc["mape"] - 2.0) < 0.6, str(acc))
        legacy_db.close()
    finally:
        db.close()
        shutil.rmtree(work, ignore_errors=True)



def run_bomb_guard():
    # ------------------------------------------- decompression-bomb guard (M9)
    # A tiny PNG can CLAIM 4.29e9 pixels; decoding it exhausts memory. The
    # header check rejects it without decoding, on stdlib alone (Pillow-free
    # boxes must still be protected).
    import struct as _struct
    import zlib as _zlib
    from app.vision import (MAX_IMAGE_EDGE, MAX_IMAGE_PIXELS, image_dimensions,
                            is_bomb_image)

    def png(path, w, h):
        sig = b"\x89PNG\r\n\x1a\n"

        def chunk(t, d):
            return (_struct.pack(">I", len(d)) + t + d
                    + _struct.pack(">I", _zlib.crc32(t + d) & 0xffffffff))
        ihdr = chunk(b"IHDR", _struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
        idat = chunk(b"IDAT", _zlib.compress(b"\x00\x00\x00\x00\x00"))
        iend = chunk(b"IEND", b"")
        with open(path, "wb") as fh:
            fh.write(sig + ihdr + idat + iend)

    work = tempfile.mkdtemp(prefix="macrolog_bomb_")
    try:
        ok = os.path.join(work, "ok.png")
        bomb = os.path.join(work, "bomb.png")
        edge = os.path.join(work, "edge.png")
        png(ok, 1200, 900)
        png(bomb, 70000, 70000)                  # 4.9e9 px from a ~70-byte file
        png(edge, MAX_IMAGE_EDGE + 1, 8)         # one axis alone too long
        check("bomb guard: normal photo passes",
              is_bomb_image(ok) is False and image_dimensions(ok) == (1200, 900))
        check("bomb guard: header bomb rejected WITHOUT decoding",
              is_bomb_image(bomb) is True and image_dimensions(bomb) == (70000, 70000))
        check("bomb guard: oversized single axis rejected",
              is_bomb_image(edge) is True)
        # pixel cap honoured exactly: edge*edge <= MAX_IMAGE_PIXELS passes
        side = int(MAX_IMAGE_PIXELS ** 0.5) - 1
        big_ok = os.path.join(work, "bigok.png")
        png(big_ok, side, side)
        check("bomb guard: within pixel cap passes", is_bomb_image(big_ok) is False)
        # non-PNG with no Pillow: dimensions None -> not falsely rejected
        junk = os.path.join(work, "j.png")
        with open(junk, "wb") as fh:
            fh.write(b"not an image at all")
        check("bomb guard: junk is not rejected at the gate",
              is_bomb_image(junk) is False)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    run_group()
    run_bomb_guard()
    # 1. Five weigh-ins / seven days must not be called reliable or adapted.
    work, db = make_db()
    try:
        for i in range(5):
            add_day(db, TODAY - timedelta(days=6 - i), 80 + (i == 4) * 1.2)
        tr = weight_trend(db.query(
            "SELECT date,value FROM weights WHERE owner=? ORDER BY date", (OWNER,)))
        check("five weigh-ins are not a reliable trend",
              tr["reliable"] is False and tr["points"] == 5, str(tr))
        s = base_settings()
        s["start_date"] = (TODAY - timedelta(days=7)).isoformat()
        r = adapt_targets(db, s, today=TODAY, owner=OWNER)
        check("short history holds the target",
              r["adjusted"] is False and s["calorie_target"] == 2400,
              str(r.get("reason")))
    finally:
        db.close(); shutil.rmtree(work, ignore_errors=True)

    # 2. A locked target is a true freeze.
    work, db = make_db()
    try:
        history(db)
        s = base_settings()
        s["calorie_target_locked"] = True
        r = adapt_targets(db, s, today=TODAY, owner=OWNER)
        check("locked target never changes",
              r["adjusted"] is False and r.get("reason") == "target locked"
              and s["calorie_target"] == 2400, str(r.get("reason")))
    finally:
        db.close(); shutil.rmtree(work, ignore_errors=True)

    # 3. Implausibly low logged intake must hold, not cut to the floor.
    work, db = make_db()
    try:
        history(db, calories=900)
        s = base_settings()
        r = adapt_targets(db, s, today=TODAY, owner=OWNER)
        check("incomplete intake logging holds the target",
              r["adjusted"] is False and "incomplete" in str(r.get("reason")).lower()
              and s["calorie_target"] == 2400, str(r.get("reason")))
    finally:
        db.close(); shutil.rmtree(work, ignore_errors=True)

    # 4. Weekly cadence: a review within seven days does not move the target.
    work, db = make_db()
    try:
        history(db)
        s = base_settings()
        s["target_adjusted_on"] = TODAY.isoformat()
        r = adapt_targets(db, s, today=TODAY, owner=OWNER)
        check("weekly cadence holds until the next review",
              r["adjusted"] is False and "next review" in str(r.get("reason")).lower()
              and s["calorie_target"] == 2400, str(r.get("reason")))
    finally:
        db.close(); shutil.rmtree(work, ignore_errors=True)

    # 5. A legitimate low proposal is smoothed and capped at 150 kcal.
    work, db = make_db()
    try:
        history(db, calories=1800)
        s = base_settings()
        r = adapt_targets(db, s, today=TODAY, owner=OWNER)
        check("target move is capped at 150 kcal",
              r["adjusted"] is True and abs(r.get("delta", 0)) <= 150,
              str(r.get("delta")))
        check("target never drops below BMR",
              s["calorie_target"] >= bmr_from_formula(s), str(s["calorie_target"]))
    finally:
        db.close(); shutil.rmtree(work, ignore_errors=True)

    # 6. One late spike on a full history cannot cause a cliff-edge cut.
    work, db = make_db()
    try:
        history(db, weight_fn=lambda i: 80.0 if i < 14 else 82.0)
        s = base_settings()
        r = adapt_targets(db, s, today=TODAY, owner=OWNER)
        check("single late outlier is smoothed, not a cliff",
              abs(r.get("delta", 0)) <= 150, str(r.get("delta")))
    finally:
        db.close(); shutil.rmtree(work, ignore_errors=True)

    # 7. Intake must use the same dates as the weight slope, not "today".
    work, db = make_db()
    try:
        for i in range(15):
            add_day(db, TODAY - timedelta(days=20 - i), 80.0, 2000)
        for i in range(5):
            add_meal_only(db, TODAY - timedelta(days=5 - i), 3000)
        s = base_settings()
        s["start_date"] = (TODAY - timedelta(days=20)).isoformat()
        r = adapt_targets(db, s, today=TODAY, owner=OWNER)
        check("intake window ends at the latest weigh-in",
              r.get("logged_avg") is not None
              and abs(r["logged_avg"] - 2000) < 1, str(r.get("logged_avg")))
        check("intake coverage is capped at 1.0",
              (r.get("intake_coverage") or 0) <= 1.0,
              str(r.get("intake_coverage")))
    finally:
        db.close(); shutil.rmtree(work, ignore_errors=True)

    # 8. A stale latest weigh-in must hold instead of driving today's target.
    work, db = make_db()
    try:
        for i in range(15):
            add_day(db, TODAY - timedelta(days=22 - i), 80.0, 2000)
        s = base_settings()
        s["start_date"] = (TODAY - timedelta(days=22)).isoformat()
        r = adapt_targets(db, s, today=TODAY, owner=OWNER)
        check("stale latest weigh-in holds the target",
              r.get("adjusted") is False and "days old" in str(r.get("reason")),
              str(r.get("reason")))
    finally:
        db.close(); shutil.rmtree(work, ignore_errors=True)

    # 9. Macro targets must fit inside the calorie target even for a very
    # heavy user with a low target.
    s = base_settings()
    s["protein_g_per_kg"] = 1.8
    s["fat_calorie_pct"] = 0.25
    m = macronutrient_targets(1000, {**s, "_current_weight_kg": 150})
    total = m["protein"] * 4 + m["carbs"] * 4 + m["fat"] * 9
    check("macro targets never exceed the calorie target",
          total <= 1000 + 1, f"{m} -> {total} kcal")

    print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
    if FAIL:
        print("failures:", ", ".join(FAIL))
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
