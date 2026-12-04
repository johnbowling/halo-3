#!/usr/bin/env python3
"""Draw a top-down picture of one simulated match from its log (needs Pillow).

    python port/tools/botsim/plot.py D:/data/halo3/runs/<tag>/game.log out.png [match number, default the last]

Shows the waypoint graph (links in grey; waypoints coloured from blue = poor position to red = good vantage,
ringed when in the map's best fifth), where the bots spent their time (yellow dots, one per bot-second, larger
when holding a position), where they got stuck (magenta crosses, with a line toward where they were trying to
go) and where they died (white squares). Height is not drawn; the colour bar in the corner shows low-to-high
ground for the small squares printed under each waypoint.
"""
import re
import sys

from PIL import Image, ImageDraw

sys.path.insert(0, __import__("os").path.dirname(__import__("os").path.abspath(__file__)))
import analyze  # noqa: E402

PAIR = re.compile(r"(\w+)=(-?[\w,]*)")


def load_extra(path):
    """Per match: waypoints (N lines) and stuck spots (X lines)."""
    matches = []
    cur = None
    nodes = {}
    with open(path, "r", errors="replace") as f:
        for line in f:
            if line.startswith("botsim M") and "ev=start" in line:
                cur = {"nodes": {}, "stuck": []}
                matches.append(cur)
                continue
            if cur is None:
                continue
            if line.startswith("botsim N "):
                d = dict(PAIR.findall(line))
                cur["nodes"][int(d["i"])] = {
                    "x": int(d["x"]) / 100.0, "y": int(d["y"]) / 100.0, "z": int(d["z"]) / 100.0,
                    "k": int(d["k"]), "v": int(d["v"]) / 100.0, "s": int(d["s"]),
                    "to": [int(t) for t in d.get("to", "").split(",") if t]}
            elif line.startswith("botsim X "):
                d = dict(PAIR.findall(line))
                cur["stuck"].append({k: int(v) / 100.0 for k, v in d.items() if k in ("x", "y", "z", "tx", "ty", "tz")})
    return matches


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    path, out = sys.argv[1], sys.argv[2]
    parsed = analyze.parse(path)
    extra = load_extra(path)
    if not parsed:
        sys.exit("no match in " + path)
    which = int(sys.argv[3]) if len(sys.argv) > 3 else len(parsed) - 1
    match = parsed[which]
    ex = extra[which] if which < len(extra) else {"nodes": {}, "stuck": []}
    nodes = ex["nodes"]

    xs = [s["x"] for s in match["S"]] + [n["x"] for n in nodes.values()]
    ys = [s["y"] for s in match["S"]] + [n["y"] for n in nodes.values()]
    zs = [n["z"] for n in nodes.values()] or [s["z"] for s in match["S"]]
    min_x, max_x, min_y, max_y = min(xs) - 2, max(xs) + 2, min(ys) - 2, max(ys) + 2
    min_z, max_z = min(zs), max(zs)
    scale = min(1500 / (max_x - min_x), 1500 / (max_y - min_y))
    w, h = int((max_x - min_x) * scale), int((max_y - min_y) * scale)

    def pt(x, y):
        return ((x - min_x) * scale, h - (y - min_y) * scale)

    im = Image.new("RGB", (w, h), (18, 20, 26))
    dr = ImageDraw.Draw(im)
    for n in nodes.values():
        for t in n["to"]:
            if t in nodes:
                dr.line([pt(n["x"], n["y"]), pt(nodes[t]["x"], nodes[t]["y"])], fill=(58, 62, 72), width=1)
    good = match["vantage_good"] / 100.0 if match["vantage_good"] is not None else 1e9
    vs = [n["v"] for n in nodes.values()] or [0.0]
    v_lo, v_hi = min(vs), max(vs)
    for n in nodes.values():
        x, y = pt(n["x"], n["y"])
        t = (n["v"] - v_lo) / (v_hi - v_lo) if v_hi > v_lo else 0.0
        col = lerp((40, 90, 220), (240, 60, 40), t)
        r = 4
        dr.ellipse([x - r, y - r, x + r, y + r], fill=col)
        if n["v"] >= good:
            dr.ellipse([x - r - 3, y - r - 3, x + r + 3, y + r + 3], outline=(255, 200, 80))
        zt = (n["z"] - min_z) / (max_z - min_z) if max_z > min_z else 0.0
        g = int(60 + 195 * zt)
        dr.rectangle([x - 2, y + 6, x + 2, y + 10], fill=(g, g, g))
    for s in match["S"]:
        x, y = pt(s["x"], s["y"])
        r = 3 if s["m"] == "hold" else 1
        dr.ellipse([x - r, y - r, x + r, y + r], fill=(255, 235, 90) if s["m"] != "hold" else (120, 255, 140))
    for st in ex["stuck"]:
        x, y = pt(st["x"], st["y"])
        tx, ty = pt(st["tx"], st["ty"])
        dr.line([x, y, tx, ty], fill=(150, 60, 150), width=1)
        dr.line([x - 5, y - 5, x + 5, y + 5], fill=(255, 60, 255), width=2)
        dr.line([x - 5, y + 5, x + 5, y - 5], fill=(255, 60, 255), width=2)
    # Deaths: the bot's last position before each death event.
    last = {}
    by_p = {}
    for s in match["S"]:
        by_p.setdefault(s["p"], []).append(s)
    for e in match["E"]:
        if e["ev"] != "death":
            continue
        prior = [s for s in by_p.get(e["p"], []) if s["t"] <= e["t"]]
        if prior:
            x, y = pt(prior[-1]["x"], prior[-1]["y"])
            dr.rectangle([x - 4, y - 4, x + 4, y + 4], outline=(255, 255, 255))
    dr.text((8, 6), "%s  match %d: %d waypoints, z %.1f..%.1f, good vantage >= %.2f" % (
        path, which, len(nodes), min_z, max_z, good), fill=(220, 220, 220))
    im.save(out)
    print(out, im.size)


if __name__ == "__main__":
    main()
