#!/usr/bin/env python3
"""How fights go in a simulated match: at what range, how fast bots close on their target, how long they take.

    python port/tools/botsim/fights.py D:/data/halo3/runs/<tag>/game.log [more logs...]
"""
import math
import re
import sys
from collections import Counter, defaultdict

PAIR = re.compile(r"(\w+)=(-?[\w,]*)")
BANDS = ("under 6", "6 to 12", "12 to 20", "over 20")


def band(d):
    return BANDS[0] if d < 6 else BANDS[1] if d < 12 else BANDS[2] if d < 20 else BANDS[3]


def main():
    for path in sys.argv[1:]:
        S, deaths = [], 0
        with open(path, "r", errors="replace") as f:
            for line in f:
                if line.startswith("botsim S "):
                    S.append({k: (v if k == "m" else int(v)) for k, v in PAIR.findall(line)})
                elif line.startswith("botsim E ") and "ev=death" in line:
                    deaths += 1
        if not S:
            continue
        pos = {(s["p"], s["t"] // 30): s for s in S}
        share, still, firing = Counter(), Counter(), Counter()
        closing, speed = defaultdict(list), defaultdict(list)
        for s in S:
            if s["tg"] < 0:
                continue
            k = s["t"] // 30
            o = pos.get((s["tg"], k))
            if not o:
                continue
            d = math.hypot(s["x"] - o["x"], s["y"] - o["y"]) / 100.0
            b = band(d)
            share[b] += 1
            firing[b] += s["f"]
            still[b] += s["d"] < 30
            s2, o2 = pos.get((s["p"], k + 1)), pos.get((s["tg"], k + 1))
            if s2 and o2 and s2["tg"] == s["tg"]:
                closing[b].append(d - math.hypot(s2["x"] - o2["x"], s2["y"] - o2["y"]) / 100.0)
                speed[b].append(s2["d"] / 100.0)
        total = sum(share.values()) or 1
        secs = max(s["t"] for s in S) / 30.0
        moving = [s["d"] / 100.0 for s in S if s["d"] >= 30]
        rules = Counter()
        for s in S:
            if s["tg"] >= 0 and "br" in s:
                rules[(RULES.get(s["br"], "?"), WEAPONS.get(s.get("w", 0), "?"))] += 1
        print("%s: %.0f s, %d deaths (%.1f a minute); speed when moving %.2f wu/s; mean shield %d%%" % (
            path, secs, deaths, deaths / secs * 60.0, sum(moving) / max(1, len(moving)),
            sum(s["sh"] for s in S) / len(S)))
        for b in BANDS:
            if not share[b]:
                continue
            c = closing[b]
            print("   target %-8s %3d%% of fighting time, standing still %2d%%, firing %2d%%, closing %.2f wu/s, own speed %.2f" % (
                b, 100 * share[b] / total, 100 * still[b] / share[b], 100 * firing[b] / share[b],
                sum(c) / max(1, len(c)), sum(speed[b]) / max(1, len(speed[b]))))
        if rules:
            n = sum(rules.values())
            print("   with a target, moving by: " + ", ".join(
                "%s/%s %d%%" % (r, w, 100 * c / n) for (r, w), c in rules.most_common(8)))


RULES = {0: "standing", 1: "grenade dodge", 2: "cover run", 3: "to high ground", 4: "fighting", 5: "unsticking",
         6: "travelling", 7: "closing in by route"}
WEAPONS = {0: "plain", 1: "scoped", 2: "melee"}


if __name__ == "__main__":
    main()
