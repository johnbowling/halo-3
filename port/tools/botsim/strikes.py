#!/usr/bin/env python3
"""Which legs of their routes bots lost faith in, and what stopped them there.

    python port/tools/botsim/strikes.py <run>/game.log [more logs...]

A bot that gets stuck on a leg of a route, or is stopped at an edge on one, marks the link ("botsim X" and
"botsim G" lines with from= and step= set); marked twice in a match the link is dropped. This counts those by the
shape of the leg (a climb, a drop, level) and by what was in the way, so that a rise in one kind shows which part
of route following is at fault. stuck.py covers every stuck event; this covers only the ones a link took the
blame for.
"""
import collections
import math
import re
import sys


def fields(line):
    return {m.group(1): int(m.group(2)) for m in re.finditer(r"(\w+)=(-?\d+)", line)}


def what(k):
    if k.get("edge", 0) >= 5:
        return "held at an edge"
    if k.get("pl", 9999) < 110:
        return "another player"
    if k["kn"] >= 0 and k["ch"] >= 0 and k["ov"] >= 0:
        return "wall"
    if k["kn"] >= 0 and k["ch"] >= 0:
        return "chest-high thing"
    if k["kn"] >= 0:
        return "knee-high thing"
    if k.get("sp", 0) > 60:
        return "moving back and forth"
    return "nothing in the way"


def main():
    total = collections.Counter()
    for path in sys.argv[1:]:
        legs = collections.Counter()
        no_leg = 0
        seconds = 0
        tally = collections.Counter()
        for line in open(path, errors="replace"):
            if line.startswith("botsim S"):
                seconds = max(seconds, fields(line)["t"] // 30)
            if not (line.startswith("botsim X") or line.startswith("botsim G")):
                continue
            k = fields(line)
            if k.get("from", -1) < 0 or k.get("step", -1) < 0:
                no_leg += 1
                continue
            dz = (k["tz"] - k["z"]) / 100.0
            shape = "drop" if dz < -0.6 else "climb" if dz > 0.4 else "level"
            why = "stopped at an edge" if line[7] == "G" else what(k)
            tally[(shape, why)] += 1
            legs[(k["from"], k["step"])] += 1
        dropped = sum(1 for v in legs.values() if v >= 2)
        name = path.replace("\\", "/").split("/")[-2]
        print(f"{name}: {seconds} s; {sum(legs.values())} marks on {len(legs)} links, {dropped} marked twice or more; "
              f"{no_leg} stops with no link to blame")
        for (shape, why), n in sorted(tally.items(), key=lambda kv: (kv[0][0], -kv[1])):
            print(f"    {shape:6s} {why:24s} {n}")
        total.update(tally)
    if len(sys.argv) > 2:
        print("all:")
        for shape in ("climb", "drop", "level"):
            print(f"    {shape:6s} {sum(n for (s, _), n in total.items() if s == shape)}")


if __name__ == "__main__":
    main()
