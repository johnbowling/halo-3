#!/usr/bin/env python3
"""Bots standing about: time spent not moving while not fighting and not holding a position.

    python port/tools/botsim/idle.py <run>/game.log [more logs...]

The stuck report only sees a bot that is trying to walk and cannot. A bot that believes it has arrived, or is held
back every tick by its own caution, stands still without ever counting as stuck. This reads the once-a-second
"botsim S" lines: a second counts as idle when the bot covered under 0.15 world units, was not in hold mode and had
no enemy in view. Reports each bot's idle share and its longest unbroken stand, and where that was.
"""
import re
import sys


def main():
    for path in sys.argv[1:]:
        bots = {}
        for line in open(path, errors="replace"):
            if not line.startswith("botsim S "):
                continue
            k = dict(re.findall(r"(\w+)=(-?\w+)", line))
            b = bots.setdefault(int(k["p"]), {"n": 0, "idle": 0, "run": 0, "best": 0, "where": None})
            b["n"] += 1
            idle = int(k["d"]) < 15 and k["m"] != "hold" and int(k["vis"]) == 0
            if idle:
                b["idle"] += 1
                b["run"] += 1
                if b["run"] > b["best"]:
                    b["best"] = b["run"]
                    b["where"] = (int(k["x"]) / 100, int(k["y"]) / 100, int(k["z"]) / 100, k["m"])
            else:
                b["run"] = 0
        name = path.replace("\\", "/").split("/")[-2]
        total = sum(b["n"] for b in bots.values()) or 1
        print(f"{name}: idle {100.0 * sum(b['idle'] for b in bots.values()) / total:.1f}% of bot time")
        for p, b in sorted(bots.items()):
            if b["best"] >= 6:
                x, y, z, mode = b["where"]
                print(f"    p{p}: idle {100 * b['idle'] // max(b['n'], 1)}% of its time, longest stand {b['best']} s "
                      f"at ({x:.1f}, {y:.1f}, {z:.1f}) in {mode}")


if __name__ == "__main__":
    main()
