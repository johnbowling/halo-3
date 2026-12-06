"""How decisive the bots were: going one way and then straight back, staying near where they spawned, and how often
what they were doing changed.

    python port/tools/botsim/indecision.py D:/data/halo3/runs/<tag>/game.log [...]

Reads the once-a-second "botsim S" lines. A reversal is a second of walking (over 1 wu) followed within 3 seconds by
a second of walking the opposite way (over 135 degrees off), with no enemy in view at either end (a strafe in a
fight is not indecision). "Near spawn" is within 12 wu of where the bot was standing at the start of that life.
"""
import math
import re
import sys
from collections import defaultdict

S_RE = re.compile(r"botsim S t=(\d+) p=(\d+) x=(-?\d+) y=(-?\d+) z=(-?\d+) .*?m=(\w+) .*?vis=(\d+)")
BR_RE = re.compile(r" br=(\d+)")
E_RE = re.compile(r"botsim E t=(\d+) p=(\d+) ev=(\w+) a=(-?\d+) b=(-?\d+)")


def report(path):
    samples = defaultdict(list)
    deaths = defaultdict(list)
    plans = defaultdict(int)
    plan_kinds = defaultdict(int)
    with open(path, errors="replace") as f:
        for line in f:
            m = S_RE.search(line)
            if m:
                t, p, x, y, z, mode, vis = m.groups()
                br = BR_RE.search(line)
                samples[int(p)].append((int(t), int(x) / 100.0, int(y) / 100.0, int(z) / 100.0, mode, int(vis),
                                        int(br.group(1)) if br else -1))
                continue
            m = E_RE.search(line)
            if m:
                t, p, ev, a, b = m.groups()
                if ev == "death":
                    deaths[int(p)].append(int(t))
                elif ev == "plan":
                    plans[int(p)] += 1
                    plan_kinds[int(a)] += 1
    print("=" * 78)
    print(path)
    total_rev = total_walk = total_near = total_s = total_mode_flips = 0
    for p in sorted(samples):
        rows = samples[p]
        rev = walks = near = mode_flips = 0
        spawn = None
        dead_ticks = sorted(deaths[p])
        moves = []
        last_mode = None
        for i, (t, x, y, z, mode, vis, br) in enumerate(rows):
            # a new life: a jump in position over 15 wu within a second, or the first row
            if i == 0 or math.hypot(x - rows[i - 1][1], y - rows[i - 1][2]) > 15.0 or \
               any(rows[i - 1][0] < d <= t for d in dead_ticks):
                spawn = (x, y)
                moves = []
                last_mode = None
            if math.hypot(x - spawn[0], y - spawn[1]) < 12.0:
                near += 1
            if last_mode is not None and mode != last_mode and vis == 0:
                mode_flips += 1
            last_mode = mode
            if i > 0 and not moves == [] or i > 0:
                px, py = rows[i - 1][1], rows[i - 1][2]
                dx, dy = x - px, y - py
                d = math.hypot(dx, dy)
                if d > 1.0 and d < 15.0 and vis == 0 and rows[i - 1][5] == 0 and br in (6, -1, 0, 5, 8, 7):
                    walks += 1
                    a = math.atan2(dy, dx)
                    for (pt, pa) in moves[-3:]:
                        diff = abs((a - pa + math.pi) % (2 * math.pi) - math.pi)
                        if t - pt <= 95 and diff > math.radians(135):
                            rev += 1
                            break
                    moves.append((t, a))
                else:
                    moves = moves[-3:]
        n = len(rows)
        total_rev += rev
        total_walk += walks
        total_near += near
        total_s += n
        total_mode_flips += mode_flips
        print("  p%-2d  reversals %3d of %3d walking seconds (%4.1f%%)   near spawn %4.1f%%   mode changes out of a fight %3d   plans %d"
              % (p, rev, walks, 100.0 * rev / max(walks, 1), 100.0 * near / max(n, 1), mode_flips, plans[p]))
    print("  all: reversals %.1f%% of walking seconds, near spawn %.1f%% of the time, %.1f mode changes a bot-minute"
          % (100.0 * total_rev / max(total_walk, 1), 100.0 * total_near / max(total_s, 1),
             total_mode_flips * 60.0 / max(total_s, 1)))
    if plan_kinds:
        print("  plans chosen: " + ", ".join("%s %d" % (k, n) for k, n in sorted(plan_kinds.items())))


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        report(arg)
