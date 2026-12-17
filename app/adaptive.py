"""Adaptive energy targets and estimate calibration.

Two feedback loops, both borrowed in spirit from MacroFactor:

1. WEIGHT -> TARGETS ("the treatment"). A least-squares slope over the last
   ~3 weeks of weight estimates the true rate of change, immune to daily water
   noise. Comparing that rate against the user's goal reveals whether logged
   intake is under-reported, and the calorie target is nudged until observed
   and desired rates agree.

2. ESTIMATE -> CORRECTION. Every time a photo estimate is edited, the pair is
   stored. Per-food-group multipliers learned from that history are applied to
   future estimates, so if the model systematically guesses low on pasta, it
   stops guessing low on pasta.
"""
from __future__ import annotations

import math
import re
import statistics
from datetime import date, timedelta

# ---------------------------------------------------------------- constants
KCAL_PER_KG = 7700.0
# A correction is one user edit of a model's estimate. Beyond a 2x error either
# way (|actual/predicted - 1| > CORRECTION_MAX_REL) the edit is a typo, a
# different portion, or someone fixing junk -- not a usable bias signal. The
# mean-based calibration_multipliers() has no median protection, so one bad
# pair can otherwise dominate a whole food group.
CORRECTION_MAX_REL = 1.0
MIN_TARGET_ADJUST = 50.0     # never move the target by a trivially small amount
MAX_TARGET_STEP = 150.0      # max change per weekly review
SMOOTHING = 0.6              # fraction of the computed correction to apply
TREND_WINDOW_DAYS = 21       # regression window for the weight slope
MIN_TREND_POINTS = 8         # enough weigh-ins before we trust the slope
MIN_TREND_DAYS = 14          # at least two weeks of trend data
MIN_LOGGED_DAYS = 10         # intake coverage before trusting maintenance
MIN_INTAKE_COVERAGE = 0.70    # at least 70% of days in the window
MIN_INTAKE_BMR_FRACTION = 0.80  # below this, intake logging is likely incomplete
MAX_WEIGHT_AGE_DAYS = 7      # a stale weigh-in must not drive today's target
# The estimate review sheet shows one rounded value per item, and the save path
# re-sums those items into the meal total (meal.total == SUM(items) is a
# stored invariant). Calibrating each item with round(macro * mult, 1) can then
# drift the total by at most this many kcal vs. round(sum * mult, 1). 2 kcal is
# within a gram of protein either way -- far below the 50 kcal target deadband
# and the 2x correction outlier gate above -- and it is what lets the client
# keep re-summing items as its source of truth.
CALORIE_TOLERANCE_KCAL = 2.0

# Order matters WITHIN each pass of food_group(): the first group whose key
# matches wins. protein_plain leads so a meat qualifier wins wherever it sits
# ("chicken caesar salad"); produce second claims the pure-vegetable heads
# ("kale chips", "eggplant parmesan" -- eggplant is a key here and word
# matching keeps "egg" out of it); fried/sauces/oily follow; sweets before
# starch so "pancake mix" stays a treat; alcohol LAST among keyword groups so
# its short fragments ("ale", "gin", "ipa") never outrank a real food word --
# "kale", "grape", "ginger" all resolve earlier or to "other".
FOOD_GROUPS = [
    ("protein_plain", ("chicken breast", "chicken", "turkey", "lean beef",
                       "pork loin", "eggs", "egg whites", "egg white", "tofu",
                       "tempeh", "white fish", "cod", "tilapia",
                       "shrimp", "prawn", "whey", "protein shake",
                       "cottage cheese", "greek yogurt", "edamame", "seitan")),
    ("produce", ("salad", "lettuce", "spinach", "kale", "broccoli", "cauliflower",
                 "carrot", "cucumber", "tomato", "pepper", "zucchini", "squash",
                 "bean sprout", "green bean", "asparagus", "cabbage", "onion",
                 "garlic", "fruit", "apple", "banana", "orange", "berry",
                 "mango", "pineapple", "watermelon", "grape", "kiwi", "pear",
                 "peach", "plum", "eggplant", "mushroom", "celery", "beet",
                 "artichoke", "corn", "pea", "peas", "strawberr", "blueberr",
                 "raspberr", "brussels")),
    ("fried_fast", ("fry", "fries", "burger", "pizza", "chicken nugget",
                    "taco", "burrito", "doner", "kebab", "corn dog", "onion ring")),
    ("sauces_dressed", ("dressing", "sauce", "gravy", "ketchup", "mayo",
                        "aioli", "curry", "stew", "marinara", "alfredo", "ranch")),
    ("oily_plant", ("avocado", "olive", "nut butter", "peanut butter", "peanut", "almond",
                    "cashew", "walnut", "pecan", "coconut", "salmon", "tuna",
                    "mackerel", "sardine", "herring", "chia", "flax")),
    ("sweets", ("cake", "cookie", "ice cream", "chocolate", "candy", "donut",
                "pastry", "croissant", "muffin", "pie", "brownie", "gelato",
                "yogurt parfait", "granola", "honey", "syrup", "juice", "soda",
                "smoothie", "latte", "frappuccino", "bubble tea")),
    ("starch", ("rice", "pasta", "noodle", "potato", "sweet potato", "bread",
                "oat", "quinoa", "couscous", "wrap", "tortilla", "bagel",
                "cereal", "grits", "polenta", "barley", "farro", "ramen",
                "pancake", "waffle")),
    ("alcohol", ("beer", "wine", "liquor", "cocktail", "vodka", "whiskey",
                 "tequila", "rum", "cider", "sake", "ipa", "lager", "stout",
                 "ale", "shot", "margarita", "gin", "bourbon")),
]

# Keys that may claim the HEAD slot (the first word of the description):
# food_group() checks the head pass before the whole-word pass, so the leading
# noun of a compound name decides the group ("rice cake" -> starch via the
# head "rice"... when it leads). Unambiguous produce nouns only: deliberately
# NOT "berry"/"grape"/"pea"/"beet" -- those are stem-ambiguous and could claim
# the head slot of an unrelated fused word. They still match whole-word in the
# second pass. "eggplant" leads here so the produce head pass claims it before
# the second pass's protein scan (the bare "egg" stem is gone from protein,
# but the head pass makes the intent explicit and order-independent).
_HEAD_KEYS = frozenset({
    "salad", "lettuce", "spinach", "kale", "broccoli", "cauliflower", "carrot",
    "cucumber", "tomato", "pepper", "zucchini", "squash", "asparagus",
    "cabbage", "onion", "garlic", "fruit", "apple", "banana", "orange",
    "mango", "pineapple", "watermelon", "kiwi", "pear", "peach", "plum",
    "eggplant", "mushroom", "celery", "artichoke", "corn", "strawberr",
    "blueberr", "raspberr", "brussels",
})

# Deliberate word-prefix keys ("oat" must still catch "oatmeal", "egg" must
# catch "eggs") get a leading word boundary only; every other key matches only
# as a whole word so "kale chips" never matches "ale" and "gin" never hides in
# "ginger tea".
_PREFIX_KEYS = frozenset({
    # Stems that must keep matching their inflections:
    "strawberr", "blueberr", "raspberr", "brussels", "oat", "egg", "grape",
    "bean", "beet", "berry",
    # Short keys that are common word fragments: leading-boundary matching is
    # what keeps "kale chips" out of alcohol ("ale"), "bar" out of beer
    # ("ipa"), and "legal" out of liquor ("gin").
    "cider", "ale", "gin", "fry", "pie", "ipa",
})


def _key_match(key: str, low: str, pos: bool = False) -> bool:
    """Word-boundary membership test for one group key.

    Whole-word by default. Prefix stems in _PREFIX_KEYS use a leading \\b only
    so they still match their inflections ("oatmeal", "eggs", "strawberries"),
    while a word like "goat" or "legal" cannot match them. With pos=True the
    key must start at word position 0 (head-noun pass).
    """
    if pos:
        # Head-noun pass: the key must START the description (position 0). It
        # may continue into the same word ("oatmeal" head-matches "oat"), but
        # a fragment that only appears mid-word ("ale" in "kale") is not the
        # head. Ambiguous short stems (berry/grape/pea/beet/egg) are excluded
        # from _HEAD_KEYS so they cannot claim the head slot at all and only
        # match whole-word in the second pass.
        return low.startswith(key)
    pat = r"\b" + re.escape(key) + ("" if key in _PREFIX_KEYS else r"\b")
    return re.search(pat, low) is not None


def food_group(text: str) -> str:
    """Map free text to a coarse group used for bias correction.

    Two passes: first any group whose key is the *head* (first word) of the
    description, then any whole-word key anywhere, in FOOD_GROUPS order. The
    head pass keeps the list order from mattering for compound names
    ("blueberry muffin" is sweets, "rice cake" is starch, "chicken caesar
    salad" is protein), while word-boundary matching keeps fragments from
    misfiring ("kale chips" is not alcohol via "ale").
    """
    low = (text or "").strip().lower()
    if not low:
        return "other"
    for group, keys in FOOD_GROUPS:
        head_keys = [k for k in keys if k in _HEAD_KEYS]
        if head_keys and any(_key_match(k, low, pos=True) for k in head_keys):
            return group
    for group, keys in FOOD_GROUPS:
        if any(_key_match(k, low) for k in keys):
            return group
    return "other"


# ------------------------------------------------------------ weight trend
def linear_slope(points):
    """Least-squares slope (units per x-unit). None if underdetermined."""
    pts = [(x, y) for x, y in points if x is not None and y is not None]
    if len(pts) < 2:
        return None
    n = float(len(pts))
    mx = sum(x for x, _ in pts) / n
    my = sum(y for _, y in pts) / n
    sxx = sum((x - mx) ** 2 for x, _ in pts)
    if sxx == 0:
        return None
    sxy = sum((x - mx) * (y - my) for x, y in pts)
    return sxy / sxx


def theil_sen_slope(points):
    """Median of pairwise slopes: robust to one bad weigh-in."""
    pts = [(x, y) for x, y in points if x is not None and y is not None]
    slopes = []
    for i in range(len(pts)):
        for j in range(i + 1, len(pts)):
            dx = pts[j][0] - pts[i][0]
            if dx:
                slopes.append((pts[j][1] - pts[i][1]) / dx)
    return statistics.median(slopes) if slopes else None


def weight_trend(rows) -> dict:
    """Robust trend over recent weights. rows = (date_str, kg) or DB Rows.

    Theil-Sen rather than least squares, so a single water-weight spike cannot
    dominate the slope. Reliability now requires two weeks and eight weigh-ins;
    the old 4-point/7-day gate trusted very thin data.
    """
    parsed = []
    for r in rows:
        try:
            if hasattr(r, "keys"):
                d, v = r["date"], r["value"]
            else:
                d, v = r[0], r[1]
            parsed.append((date.fromisoformat(str(d)[:10]), float(v)))
        except (ValueError, TypeError, KeyError, IndexError):
            continue
    if not parsed:
        return {"slope_kg_per_week": None, "current_kg": None, "points": 0,
                "days_covered": 0, "reliable": False, "latest_day": None,
                "window_start": None, "window_end": None, "window_days": 0}
    parsed.sort(key=lambda x: x[0])

    latest_day = max(d for d, _ in parsed)
    cutoff = latest_day - timedelta(days=TREND_WINDOW_DAYS)
    # The cutoff is exclusive so a full window is exactly TREND_WINDOW_DAYS
    # calendar days, matching the intake query below.
    window = [(d, v) for d, v in parsed if d > cutoff]
    if len(window) < 2:
        window = parsed[-min(len(parsed), 6):]

    base = min(d for d, _ in window)
    window_start = min(d for d, _ in window)
    window_end = max(d for d, _ in window)
    window_days = (window_end - window_start).days + 1
    pts = [((d - base).days, v) for d, v in window]
    slope_per_day = theil_sen_slope(pts)

    if slope_per_day is not None:
        intercept = statistics.median(v - slope_per_day * x for x, v in pts)
        smoothed = intercept + slope_per_day * pts[-1][0]
        # Blend with the median of the last three readings, not just the raw
        # latest one, so a one-day spike does not become "current weight".
        recent = statistics.median(v for _, v in window[-3:])
        smoothed = 0.75 * smoothed + 0.25 * recent
    else:
        smoothed = statistics.median(v for _, v in window[-3:])

    days = (max(d for d, _ in window) - min(d for d, _ in window)).days
    return {
        "slope_kg_per_week": round(slope_per_day * 7.0, 3) if slope_per_day is not None else None,
        "current_kg": round(smoothed, 2),
        "points": len(window),
        "days_covered": days,
        "reliable": len(window) >= MIN_TREND_POINTS and days >= MIN_TREND_DAYS,
        "latest_day": window_end.isoformat(),
        "window_start": window_start.isoformat(),
        "window_end": window_end.isoformat(),
        "window_days": window_days,
    }


# ------------------------------------------------------------- energy needs
def bmr_from_formula(settings: dict, weight_kg=None):
    """Mifflin-St Jeor BMR. This is the safety floor for a calorie target."""
    sex = settings.get("sex", "male")
    age = float(settings.get("age") or 30)
    height_cm = float(settings.get("height_cm") or 175)
    w = weight_kg or float(settings.get("starting_weight_kg") or 80)
    base = 10.0 * w + 6.25 * height_cm - 5.0 * age
    base += 5 if sex == "male" else -161
    return round(base)


def tdee_from_formula(settings: dict, weight_kg=None):
    """Mifflin-St Jeor baseline, used only to seed the first target."""
    activity = float(settings.get("activity_factor") or 1.35)
    return round(bmr_from_formula(settings, weight_kg) * activity)


def macronutrient_targets(calorie_target: float, settings: dict) -> dict:
    """Protein by bodyweight, fat as % of calories, carbs fill the rest."""
    weight = settings.get("_current_weight_kg") or float(
        settings.get("starting_weight_kg") or 80)
    g_per_kg = float(settings.get("protein_g_per_kg") or 1.8)
    protein_g = round(g_per_kg * weight)
    fat_pct = float(settings.get("fat_calorie_pct") or 0.25)
    fat_g = round(calorie_target * fat_pct / 9.0)

    remaining = calorie_target - (protein_g * 4 + fat_g * 9)
    if remaining < 0:
        # Protein alone nearly fills the budget. Keep the fat floor only when
        # it actually fits; otherwise scale protein and fat down together so
        # the returned macros never promise more calories than the target.
        room_for_fat = max(0.0, calorie_target - protein_g * 4)
        max_fat = room_for_fat / 9.0
        if max_fat >= 30.0:
            fat_g = round(min(max(30.0, room_for_fat * fat_pct / 9.0), max_fat))
        else:
            total = protein_g * 4 + fat_g * 9
            scale = calorie_target / total if total else 0.0
            protein_g = round(protein_g * scale)
            fat_g = round(fat_g * scale)
        # Rounding can leave a few kcal over; trim protein to fit exactly.
        protein_g = max(0, min(protein_g,
                               int((calorie_target - fat_g * 9) // 4)))
        remaining = max(0.0, calorie_target - protein_g * 4 - fat_g * 9)
    carbs_g = round(remaining / 4.0)

    # Fiber target: 14 g per 1000 kcal (US Dietary Reference Intake), which scales
    # with the calorie target instead of being a fixed number that is unreachable
    # on a cut. Fiber is a SUBSET of carbs above -- this is a floor to aim for,
    # not a fourth macro to add into the calorie budget.
    fiber_g = round(calorie_target / 1000.0 * 14.0)

    return {"calories": round(calorie_target), "protein": protein_g,
            "carbs": carbs_g, "fat": fat_g, "fiber": fiber_g}


def adapt_targets(db, settings: dict, today=None, owner: str = "default",
                  force: bool = False) -> dict:
    """Core loop: reconcile logged intake against observed weight change.

    Safety rules (in order):
      1. a locked target is never changed;
      2. no adaptation before 14 days / 8 weigh-ins / 10 logged days;
      3. hold when intake logging looks incomplete;
      4. monthly? no -> weekly cadence, 60% smoothing, max 150 kcal per move;
      5. never propose below BMR (Mifflin-St Jeor).
    """
    today = today or date.today()
    rows = db.query(
        "SELECT date, value FROM weights WHERE date <= ? AND owner=? ORDER BY date",
        (today.isoformat(), owner))
    trend = weight_trend(rows)
    weekly_rate = float(settings.get("weekly_rate_kg") or 0.0)
    seed = tdee_from_formula(settings, trend["current_kg"])
    bmr = bmr_from_formula(settings, trend["current_kg"])
    formula_target = round(seed + weekly_rate * KCAL_PER_KG / 7.0)
    result = {"trend": trend, "adjusted": False, "seed": seed, "bmr": bmr,
              "target": formula_target}

    if settings.get("calorie_target_locked"):
        result.update(reason="target locked",
                      target=settings.get("calorie_target") or formula_target)
        return result

    window_end = trend.get("window_end")
    if window_end:
        try:
            weight_age = (today - date.fromisoformat(str(window_end)[:10])).days
        except ValueError:
            weight_age = None
        if weight_age is not None and weight_age > MAX_WEIGHT_AGE_DAYS:
            result.update(
                reason=f"latest weigh-in is {weight_age} days old; log a new weight",
                target=settings.get("calorie_target") or formula_target)
            return result

    start_date = settings.get("start_date")
    elapsed = None
    if start_date:
        try:
            elapsed = (today - date.fromisoformat(str(start_date)[:10])).days
        except ValueError:
            elapsed = None
    if elapsed is not None and elapsed < MIN_TREND_DAYS:
        result["reason"] = f"need {MIN_TREND_DAYS} days of data (have {max(0, elapsed)})"
        return result

    # Average logged intake over the exact window the weight slope uses, so the
    # two numbers describe the identical period. COUNT(DISTINCT date) guards
    # against one heavily-logged day outweighing sparse days.
    window_start = trend.get("window_start")
    if window_start and window_end:
        avg = db.one(
            "SELECT AVG(day_total) a, COUNT(*) d FROM ("
            "  SELECT date, SUM(calories) day_total FROM meals"
            "  WHERE date >= ? AND date <= ? AND owner=? GROUP BY date)",
            (window_start, window_end, owner))
    else:
        avg = None
    logged_avg = avg["a"] if avg else None
    logged_days = int(avg["d"]) if avg else 0
    result.update(logged_avg=round(logged_avg) if logged_avg else None,
                  logged_days=logged_days)

    if not trend["reliable"]:
        result["reason"] = (f"need {MIN_TREND_POINTS} weigh-ins over "
                            f"{MIN_TREND_DAYS} days")
        return result
    if not logged_avg or logged_days < MIN_LOGGED_DAYS:
        result["reason"] = f"need {MIN_LOGGED_DAYS} logged-intake days (have {logged_days})"
        return result

    window_days = int(trend.get("window_days") or 0)
    coverage = logged_days / float(window_days) if window_days else 0.0
    coverage = min(1.0, max(0.0, coverage))
    result["intake_coverage"] = round(coverage, 2)
    if coverage < MIN_INTAKE_COVERAGE:
        result["reason"] = f"intake logged on {logged_days} of {window_days} days"
        return result
    if logged_avg < bmr * MIN_INTAKE_BMR_FRACTION:
        result["reason"] = (f"logged intake looks incomplete "
                            f"({round(logged_avg)} kcal/day); holding")
        return result

    if not force and settings.get("target_adjusted_on"):
        try:
            since = (today - date.fromisoformat(
                str(settings["target_adjusted_on"])[:10])).days
        except ValueError:
            since = None
        if since is not None and since < 7:
            result.update(reason=f"next review in {7 - since} days",
                          target=settings.get("calorie_target") or formula_target)
            return result

    observed_kcal_per_day = trend["slope_kg_per_week"] * KCAL_PER_KG / 7.0
    maintenance_est = logged_avg - observed_kcal_per_day
    if maintenance_est < bmr * 0.85:
        result.update(reason="trend and intake disagree; holding target",
                      maintenance=round(maintenance_est),
                      target=settings.get("calorie_target") or formula_target)
        return result

    # Blend with the formula estimate; the more real data we have, the more we
    # trust observation over the population-average equation.
    data_weight = min(0.85, logged_days / 21.0)
    baseline = seed or maintenance_est
    true_maintenance = (data_weight * maintenance_est + (1 - data_weight) * baseline)
    proposed = true_maintenance + weekly_rate * KCAL_PER_KG / 7.0

    # The safety floor is BMR, not a fraction of TDEE. A target below BMR is
    # what made a single heavy weigh-in look like "near starvation".
    floor = max(1200.0, float(bmr))
    ceiling = (seed or 2600) * 1.55
    clamped = min(max(proposed, floor), ceiling)
    result.update(maintenance=round(true_maintenance), proposed=round(proposed),
                  floor=round(floor), ceiling=round(ceiling))

    current = settings.get("calorie_target")
    if current is None:
        settings["calorie_target"] = round(clamped)
        settings["target_adjusted_on"] = today.isoformat()
        result.update(adjusted=True, target=round(clamped), delta=0,
                      reason=f"initial estimate from {logged_days} logged days")
        return result

    current = float(current)
    if abs(clamped - current) < max(MIN_TARGET_ADJUST, abs(current) * 0.03):
        result.update(reason="within deadband", target=round(current), delta=0)
        return result

    desired = current + SMOOTHING * (clamped - current)
    step = max(-MAX_TARGET_STEP, min(MAX_TARGET_STEP, desired - current))
    new_target = round(current + step)
    if abs(new_target - current) < MIN_TARGET_ADJUST:
        result.update(reason="within deadband", target=round(current), delta=0)
        return result

    settings["calorie_target"] = new_target
    settings["target_adjusted_on"] = today.isoformat()
    reason = (f"observed {trend['slope_kg_per_week']:+.2f} kg/wk on "
              f"{round(logged_avg)} kcal/day vs goal {weekly_rate:+.2f} kg/wk")
    if abs(step) >= MAX_TARGET_STEP:
        reason += f"; capped at {int(MAX_TARGET_STEP)} kcal"
    result.update(adjusted=True, target=new_target,
                  delta=round(new_target - current), reason=reason)
    return result


# ------------------------------------------------- estimate calibration
def calibration_multipliers(db, field: str = "calories", min_samples: int = 3,
                            owner: str = "default") -> dict:
    """Per-food-group ratio of actual/predicted, shrunk toward 1.0.

    Only `pred_source='model'` rows count. Rows tagged `saved_estimate` came
    from the old fallback that measured a user's edit against their own previous
    value (see record_correction), so they encode the user's editing habits, not
    model error -- including them scales every estimate by a number that looks
    learned but was never measured. Excluding rather than deleting keeps the
    history intact and the change reversible.
    """
    rows = db.query(
        "SELECT m.description, m.kind, e.predicted, e.actual "
        "FROM estimates e JOIN meals m ON m.id = e.meal_id "
        "WHERE e.field = ? AND m.owner = ? AND e.pred_source = 'model'",
        (field, owner))
    buckets = {}
    for r in rows:
        if not r["predicted"]:
            continue
        group = food_group(f"{r['description']} {r['kind']}")
        buckets.setdefault(group, []).append(r["actual"] / r["predicted"])

    out = {}
    for group, ratios in buckets.items():
        n = len(ratios)
        if n < min_samples:
            continue
        mean = sum(ratios) / n
        # James-Stein style shrinkage: trust a group more as samples accumulate.
        shrunk = 1.0 + (n / (n + 5.0)) * (mean - 1.0)
        out[group] = round(min(2.0, max(0.5, shrunk)), 3)
    return out


# What a stored correction's "predicted" column means:
#   model          -> the model's own pre-calibration numbers (the true
#                     estimate). A correction measured against this is real
#                     model error, so learned multipliers CONVERGE: calibrating
#                     an estimate by 1.3 that was 30% low yields a residual
#                     ratio ~1.0 instead of a self-cancelling fade.
#   saved_estimate -> rows saved the meal *as logged* (calibrated or
#                     user-adjusted values); measuring against them measures
#                     the user's edit against the user's edit -- which makes
#                     the learner fade toward 1.0 instead of the true bias.
# record_correction prefers the pre-calibration prediction; multipliers fall
# back to saved_estimate rows so history learned before this fix is not lost.
PRED_SOURCE_MODEL = "model"
# No longer written: measuring an edit against the user's own previous value is
# their editing habits, not model error (see record_correction). Kept because the
# value still appears in historical rows, and the queries filter on it.
PRED_SOURCE_SAVED = "saved_estimate"


def prediction_from_raw(raw):
    """Extract the model's PRE-calibration meal numbers from a saved raw
    estimate payload. Returns None when nothing usable is there (no dict, all
    zeros) so the caller can fall back to the saved-as-logged values.

    The client saves the estimate response's `raw` verbatim (the model's own
    JSON: total_calories... / totals / items), which calibration never touches.
    """
    if not isinstance(raw, dict):
        return None
    out = {}
    for field in ("calories", "protein", "carbs", "fat"):
        v = raw.get(f"total_{field}")
        if v is None:
            v = raw.get(f"{field}_total")
        if v is None:
            v = raw.get(field)
        try:
            x = float(v)
        except (TypeError, ValueError, OverflowError):
            x = 0.0
        out[field] = x if math.isfinite(x) and x > 0 else 0.0
    if not any(out.values()):
        # No top-level totals: derive from the model's own item list.
        for it in (raw.get("items") or []):
            if not isinstance(it, dict):
                continue
            for field in ("calories", "protein", "carbs", "fat"):
                try:
                    x = float(it.get(field) or 0)
                except (TypeError, ValueError, OverflowError):
                    continue
                if math.isfinite(x) and x > 0:
                    out[field] += x
    return out if any(out.values()) else None


def record_correction(db, meal_id: int, old: dict, new: dict, ts_now: int,
                      prediction: dict | None = None) -> int:
    """Store estimate-vs-actual pairs when a MODEL estimate is corrected.

    Only the FIRST edit of a meal trains the calibrator: after that the stored
    value is whatever the user last typed, and measuring against it would learn
    from the user's nudges (100->150->225->... would inflate the multiplier)
    rather than from the model's error.

    `old["provider"]` is the gate: it is written server-side from the estimate
    response and checked against the provider registry, so hand-typed meals
    ("" provider) and legacy rows never train the loop. The estimate row is the
    write-once marker that enforces first-edit-only.

    `prediction` carries the model's PRE-calibration numbers (the server
    derives it from the saved raw estimate). When it is missing, nothing is
    recorded.

    That replaced an earlier fallback to the saved-as-logged values, tagged
    `saved_estimate`, which trained the loop. It should not have: with no raw
    estimate there is no model number to compare against, so the comparison is
    against `old` -- whatever the user last saved -- and measuring a later edit
    against an earlier edit is precisely the "100->150->225 inflates the
    multiplier" failure this function's own docstring warns about. The fallback
    also fed itself, because a calibrated estimate gets saved and becomes the
    next baseline, so the error compounds each cycle.

    It ran unattended for weeks and produced 187 rows of which 100% were
    `saved_estimate` -- the entire calibration signal was the user's own edit
    history labelled as model accuracy, with 30 of 53 calorie corrections more
    than 25% off, and shrinkage `n/(n+5)` still extending ~55% trust to it.
    Silently skipping is the correct behaviour: the loop goes quiet until there
    is a real model number to learn from, rather than learning the wrong thing.
    """
    if str(old.get("provider") or "").strip().lower() in ("", "stub"):
        return 0
    if db.one("SELECT 1 FROM estimates WHERE meal_id=? LIMIT 1", (meal_id,)):
        return 0
    if not prediction:
        return 0
    pred_src = PRED_SOURCE_MODEL
    rows = []
    for field in ("calories", "protein", "carbs", "fat"):
        base = prediction
        try:
            pred = float(base.get(field) or 0)
            act = float(new.get(field) or 0)
        except (TypeError, ValueError, OverflowError):
            continue
        if pred <= 0 or act <= 0 or abs(act - pred) < 1e-6:
            continue
        rel = abs(act - pred) / pred
        if rel > CORRECTION_MAX_REL:
            continue
        rows.append((meal_id, field, pred, act, abs(act - pred),
                     rel, ts_now, pred_src))
    if rows:
        db.executemany(
            "INSERT INTO estimates(meal_id,field,predicted,actual,abs_error,"
            "rel_error,logged_at,pred_source) VALUES(?,?,?,?,?,?,?,?)", rows)
    return len(rows)


def _scaled_fields(value, mult):
    """A numeric meal field scaled by `mult`, clamped to NUM_LIMITS-style
    sanity. Returns None when the field is absent or not a number so the
    caller can leave it untouched."""
    try:
        x = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if x <= 0:
        return x if x == 0 else None
    if x > 100000:
        # Out-of-band number in a stored raw payload; leave the field alone.
        return None
    return round(x * mult, 1)


def _scale_items(items, mult):
    """Scale every component's macros by `mult`.

    Items are scaled in a copy so the same estimate dict can be re-run (the
    review sheet keeps editing the same object); grams/names are untouched.
    Fiber scales with the rest of the macros and stays a SUBSET of the scaled
    carbs it sits inside.
    """
    out = []
    for it in (items or []):
        if not isinstance(it, dict):
            continue
        row = dict(it)
        for k in ("calories", "protein", "carbs", "fat", "fiber"):
            if k in row:
                v = _scaled_fields(row[k], mult)
                if v is not None:
                    row[k] = v
        if row.get("fiber") is not None and row.get("carbs") is not None:
            try:
                row["fiber"] = min(float(row["fiber"]), float(row["carbs"]))
            except (TypeError, ValueError):
                pass
        out.append(row)
    return out


def apply_calibration(meal: dict, multipliers: dict):
    """Scale an estimate by learned per-group bias. Returns (meal, changed).

    Totals AND components are scaled with the same multiplier: the save path
    re-sums items into the meal total (meal.total == SUM(items)), so scaling
    only the totals would be silently discarded whenever a meal has components
    -- which is every photo estimate. Fiber is a subset of carbs, so it scales
    too (inside the scaled carbs, not added on top).
    """
    if not multipliers:
        return meal, False
    group = food_group(f"{meal.get('description', '')} {meal.get('kind', '')}")
    mult = multipliers.get(group)
    if not mult or abs(mult - 1.0) < 0.02:
        return meal, False
    adjusted = dict(meal)
    if "items" in adjusted:
        adjusted["items"] = _scale_items(adjusted.get("items"), mult)
    for field in ("calories", "protein", "carbs", "fat", "fiber"):
        v = _scaled_fields(meal.get(field), mult)
        if v is not None:
            adjusted[field] = v
    # Fiber is a subset of carbs. Scaling both by the same multiplier normally
    # preserves that, but rounding can still make the two cross.
    if adjusted.get("fiber") is not None and adjusted.get("carbs") is not None:
        try:
            adjusted["fiber"] = min(float(adjusted["fiber"]),
                                    float(adjusted["carbs"]))
        except (TypeError, ValueError):
            pass
    adjusted["calibration"] = {"group": group, "mult": mult}
    adjusted["notes"] = (meal.get("notes", "") +
                         f" [calibrated {group} x{mult}]").strip()
    return adjusted, True


def accuracy_summary(db, owner: str = "default") -> dict:
    """How good is the estimator, per field? Drives the UI trust badge.

    Model rows only, for the same reason calibration_multipliers excludes them:
    a `saved_estimate` row compares the user's edit to their own previous value,
    so counting it would show a "35% estimator error" badge that describes how
    the user types rather than how the model performs. The badge is where a wrong
    number is most likely to be believed, so it reports nothing rather than that.
    """
    out = {}
    for field in ("calories", "protein", "carbs", "fat"):
        rows = db.query(
            "SELECT e.rel_error AS rel, (e.actual-e.predicted)/e.predicted AS s "
            "FROM estimates e JOIN meals m ON m.id=e.meal_id "
            "WHERE e.field=? AND e.predicted>0 AND m.owner=? "
            "AND e.pred_source = 'model' "
            "ORDER BY e.logged_at DESC LIMIT 50",
            (field, owner))
        errs = [r["rel"] for r in rows]
        if not errs:
            out[field] = {"n": 0, "mape": None, "bias": None}
            continue
        out[field] = {
            "n": len(errs),
            "mape": round(100 * sum(errs) / len(errs), 1),
            "bias": round(100 * sum(r["s"] for r in rows) / len(rows), 1),
        }
    return out
