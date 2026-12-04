#!/usr/bin/env python3
"""What bots that got stuck were up against, from the detail the game logs with each stuck event.

    python port/tools/botsim/stuck.py D:/data/halo3/runs/<tag>/game.log [-v]
"""
import math
import re
import sys
from collections import Counter, defaultdict

PAIR = re.compile(r"(\w+)=(-?[\w,]*)")
RULES = {0: "standing", 1: "grenade dodge", 2: "cover run", 3: "to high ground", 4: "fighting", 5: "unsticking",
         6: "travelling", 7: "closing in by route"}


def classify(x, path_len):
    if path_len >= 0.9:
        return "running back and forth"
    if x["pl"] < 130:
        return "another player in the way"
    if x["gr"] == 0:
        return "edge ahead"
    if x["mv"] < 20:
        return "not pushing"
    if x["ch"] >= 0 and x["ov"] >= 0:
        return "wall"
    if x["ch"] >= 0:
        return "chest-high thing, clear above"
    if x["kn"] >= 0:
        return "knee-high thing"
    return "nothing in the way"


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("-")]
    verbose = "-v" in sys.argv
    for path in args:
        X, S = [], defaultdict(list)
        with open(path, "r", errors="replace") as f:
            for line in f:
                if line.startswith("botsim X "):
                    X.append({k: int(v) for k, v in PAIR.findall(line)})
                elif line.startswith("botsim S "):
                    d = dict(PAIR.findall(line))
                    S[int(d["p"])].append((int(d["t"]), int(d["d"])))
        alive = sum(len(v) for v in S.values())
        print("%s: %d stuck events, %.2f per bot-minute" % (path, len(X), len(X) / (alive / 60.0) if alive else 0))
        kinds = Counter()
        rows = []
        for x in X:
            if "kn" not in x:
                continue
            near = [d for (t, d) in S[x["p"]] if x["t"] - 26 <= t <= x["t"] + 4]
            kind = classify(x, max(near) / 100.0 if near else 0.0)
            dist = math.hypot(x["x"] - x["tx"], x["y"] - x["ty"]) / 100.0
            on = "no route" if x["step"] < 0 else ("on a link" if x["from"] >= 0 else "cutting across")
            kinds[(kind, RULES.get(x["br"], "?"), on)] += 1
            rows.append((kind, x, dist))
        for (kind, rule, on), n in kinds.most_common():
            print("   %3d  %-30s %-20s %s" % (n, kind, rule, on))
        streaks = Counter(x.get("streak", 1) for x in X)
        print("   times running in the same place: " + ", ".join("%dx: %d" % (k, v) for k, v in sorted(streaks.items())))
        if verbose:
            for kind, x, dist in rows:
                print("   %s  dist %.1f  %s" % (kind, dist, x))


if __name__ == "__main__":
    main()
