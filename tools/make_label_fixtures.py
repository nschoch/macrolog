#!/usr/bin/env python3
"""Render synthetic Nutrition Facts panels plus a label_eval manifest.

Needs Pillow (the bundled DSH python has it; the system python may not):

  <a python3 with Pillow installed> \ \
      tools/make_label_fixtures.py /tmp/labelfix

The panels are synthetic, so they only prove the pipeline reads a label, scales
by servings and keeps the JSON contract. For real accuracy, photograph the
panels of products you actually eat and put their numbers in a manifest by hand
-- see tools/label_eval.py for the format.
"""
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

CASES = [
    {
        "id": "greek-yogurt",
        "product": "Cedar Ridge Greek Yogurt, plain nonfat",
        "servings_per_container": 1,
        "serving_size": "1 cup (170 g)",
        "panel": {"calories": 100, "fat": 0, "sodium": 60, "carbs": 6,
                  "fiber": 0, "sugars": 4, "protein": 17},
        "description": "1 cup",
        # 1 cup of this tub = 1 serving
        "servings_eaten": 1,
        "serving_grams": 170,
    },
    {
        "id": "trail-mix",
        "product": "Juniper Trail Mix",
        "servings_per_container": 6,
        "serving_size": "1/4 cup (30 g)",
        "panel": {"calories": 150, "fat": 9, "sodium": 45, "carbs": 12,
                  "fiber": 2, "sugars": 5, "protein": 5},
        "description": "2 servings",
        "servings_eaten": 2,
        "serving_grams": 30,
    },
    {
        "id": "orchard-bar",
        "product": "Orchard Bar, apple cinnamon",
        "servings_per_container": 1,
        "serving_size": "1 bar (55 g)",
        "panel": {"calories": 200, "fat": 7, "sodium": 85, "carbs": 22,
                  "fiber": 5, "sugars": 12, "protein": 12},
        "description": "1 bar",
        "servings_eaten": 1,
        "serving_grams": 55,
    },
]


def _font(size: int):
    try:
        return ImageFont.load_default(size=size)
    except TypeError:                      # Pillow < 10.1
        return ImageFont.load_default()


def draw_panel(case: dict, path: str) -> None:
    W, H = 900, 1240
    img = Image.new("RGB", (W, H), (250, 248, 243))
    d = ImageDraw.Draw(img)
    ink = (20, 20, 22)
    f_title, f_bold, f_body, f_cal = _font(46), _font(30), _font(26), _font(58)

    y = 40
    d.text((40, y), "Nutrition Facts", font=f_title, fill=ink)
    y += 74
    d.line([(40, y), (W - 40, y)], fill=ink, width=3)
    y += 14
    d.text((40, y), f"{case['servings_per_container']} servings per container",
           font=f_body, fill=ink)
    y += 40
    d.text((40, y), "Serving size", font=f_bold, fill=ink)
    d.text((250, y), case["serving_size"], font=f_body, fill=ink)
    y += 42
    d.line([(40, y), (W - 40, y)], fill=ink, width=7)
    y += 16
    d.text((40, y), "Calories", font=f_bold, fill=ink)
    d.text((640, y - 12), str(case["panel"]["calories"]), font=f_cal, fill=ink)
    y += 74
    d.line([(40, y), (W - 40, y)], fill=ink, width=3)
    y += 10
    rows = [
        ("Total Fat", f"{case['panel']['fat']} g"),
        ("  Saturated Fat", "0 g"),
        ("Sodium", f"{case['panel']['sodium']} mg"),
        ("Total Carbohydrate", f"{case['panel']['carbs']} g"),
        ("  Dietary Fiber", f"{case['panel']['fiber']} g"),
        ("  Total Sugars", f"{case['panel']['sugars']} g"),
        ("Protein", f"{case['panel']['protein']} g"),
    ]
    for label, value in rows:
        d.text((40, y), label, font=f_body, fill=ink)
        d.text((720, y), value, font=f_body, fill=ink)
        d.line([(40, y + 36), (W - 40, y + 36)], fill=(190, 190, 190), width=1)
        y += 46
    d.text((40, y + 12), "Not a real product. Synthetic fixture for evaluation.",
           font=_font(20), fill=(120, 120, 120))
    img.save(path)


def main() -> int:
    out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/labelfix"
    os.makedirs(os.path.join(out, "panels"), exist_ok=True)
    cases = []
    for case in CASES:
        rel = os.path.join("panels", f"{case['id']}.png")
        draw_panel(case, os.path.join(out, rel))
        eaten = case["servings_eaten"]
        truth = {"grams": case["serving_grams"] * eaten,
                 "calories": case["panel"]["calories"] * eaten}
        for macro in ("protein", "carbs", "fat", "fiber"):
            truth[macro] = case["panel"][macro] * eaten
        cases.append({
            "id": case["id"],
            "photos": [rel.replace(os.sep, "/")],
            "description": case["description"],
            "truth": truth,
            "source": (f"synthetic label: {eaten} x {case['serving_size']} "
                       f"({case['product']})"),
        })
    manifest = os.path.join(out, "manifest.json")
    with open(manifest, "w") as fh:
        json.dump({"cases": cases}, fh, indent=2)
    print(f"wrote {len(cases)} panels + {manifest}")
    for c in cases:
        print(" ", c["id"], c["truth"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
