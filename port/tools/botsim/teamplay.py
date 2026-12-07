#!/usr/bin/env python3
"""How the bots play as a team: team sizes, bunching up with their own side, and hurting their own side.

    python port/tools/botsim/teamplay.py D:/data/halo3/runs/<tag>/game.log [more logs...] [--radius 3.0]

Reads the "botsim ..." lines of a simulation log (see analyze.py for what they are). In a free-for-all every
player is their own team, so the bunching numbers there are a baseline of zero to compare a team game against.

    bunched      a bot with two or more teammates within --radius world units (same floor)
    ... idle     bunched, moved under 1 world unit in the last second, and no enemy in view: standing in a knot
"""
import re
import sys
from collections import Counter, defaultdict

PAIR = re.compile(r"(\w+)=(-?\w+)")


def report(path, radius):
    team = {}
    samples = defaultdict(dict)  # second -> player -> the S line's fields
    deaths = []
    for line in open(path, "r", errors="replace"):
        if line.startswith("botsim K"):
            d = dict(PAIR.findall(line))
            team[int(d["p"])] = int(d["team"])
        elif line.startswith("botsim S "):
            d = dict(PAIR.findall(line))
            samples[int(d["t"]) // 30][int(d["p"])] = d
        elif line.startswith("botsim E") and "ev=death" in line:
            d = dict(PAIR.findall(line))
            deaths.append((int(d["p"]), int(d["a"])))
    sizes = Counter(team.values())
    total = Counter()
    bunched = Counter()
    idle = Counter()
    for sec, cur in samples.items():
        part = sec // 30
        for p, s in cur.items():
            x, y, z = int(s["x"]) / 100.0, int(s["y"]) / 100.0, int(s["z"]) / 100.0
            near = 0
            for q, o in cur.items():
                if q == p or team.get(q) != team.get(p):
                    continue
                if ((x - int(o["x"]) / 100.0) ** 2 + (y - int(o["y"]) / 100.0) ** 2 < radius * radius
                        and abs(z - int(o["z"]) / 100.0) < 1.5):
                    near += 1
            total[part] += 1
            if near >= 2:
                bunched[part] += 1
                if int(s["d"]) < 100 and s["vis"] == "0":
                    idle[part] += 1
    all_total = max(sum(total.values()), 1)
    by_mate = sum(1 for p, a in deaths if a >= 0 and a != p and team.get(a) == team.get(p))
    print(path)
    print("  teams:      " + ", ".join("team %d: %d" % (t, n) for t, n in sorted(sizes.items()))
          if len(sizes) < len(team) else "  teams:      free-for-all, %d players" % len(team))
    print("  bunched:    %.1f%% of bot time, idle in a knot %.1f%%" % (
        100.0 * sum(bunched.values()) / all_total, 100.0 * sum(idle.values()) / all_total))
    print("  over time:  " + "  ".join("%ds %d%%/%d%%" % (
        part * 30, 100 * bunched[part] // total[part], 100 * idle[part] // total[part]) for part in sorted(total)))
    print("  deaths:     %d, of them last hurt by a teammate %d" % (len(deaths), by_mate))


def main():
    args = sys.argv[1:]
    radius = 3.0
    if "--radius" in args:
        i = args.index("--radius")
        radius = float(args[i + 1])
        del args[i:i + 2]
    if not args:
        print(__doc__)
        return 1
    for path in args:
        report(path, radius)
    return 0


if __name__ == "__main__":
    sys.exit(main())
