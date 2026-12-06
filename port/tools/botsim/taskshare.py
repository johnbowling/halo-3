"""How much of the time bots spend doing what the game type asks: per task, how far from it they are and what they
are doing instead.

    python port/tools/botsim/taskshare.py D:/data/halo3/runs/<tag>/game.log [...]

Reads the once-a-second "botsim S" lines (tk = task kind x 10 + weight, td = distance to the task's place x 100).
Task kinds: 1 take, 2 carry, 3 stand (a hill, a territory, a bomb goal), 4 guard, 5 escort, 6 hunt, 7 board a
vehicle. "On it" is within 3 world units of the task's place.
"""
import re
import sys
from collections import Counter, defaultdict

S_RE = re.compile(r"botsim S t=(\d+) p=(\d+) .*?m=(\w+) tg=(-?\d+) vis=(\d+).* tk=(\d+) td=(-?\d+)")
KINDS = {0: "none", 1: "take", 2: "carry", 3: "stand", 4: "guard", 5: "escort", 6: "hunt", 7: "board"}


def report(path):
    n = 0
    by_kind = Counter()
    on = Counter()
    doing = defaultdict(Counter)
    near_long = defaultdict(int)  # bot -> seconds 1.5..5 wu from a take/stand task's place (close but not getting there)
    events = Counter()
    for line in open(path, errors="replace"):
        m = S_RE.search(line)
        if m:
            t, p, mode, tg, vis, tk, td = m.groups()
            n += 1
            kind = int(tk) // 10
            d = int(td) / 100.0
            by_kind[kind] += 1
            if kind and d < 3.0:
                on[kind] += 1
            doing[kind][mode + ("/enemy" if vis != "0" else "")] += 1
            if kind in (1, 3) and 1.5 < d < 5.0 and vis == "0":
                near_long[int(p)] += 1
            continue
        for ev in ("objon", "objoff", "task"):
            if " ev=%s " % ev in line:
                events[ev] += 1
    print("=" * 78)
    print(path)
    print("  bot-seconds %d" % n)
    for k in sorted(by_kind):
        share = 100.0 * by_kind[k] / max(n, 1)
        print("  %-7s %4.1f%% of the time, on it %4.1f%% of that; doing: %s" % (
            KINDS.get(k, k), share, 100.0 * on[k] / max(by_kind[k], 1),
            ", ".join("%s %d%%" % (md, 100 * c // max(by_kind[k], 1)) for md, c in doing[k].most_common(5))))
    if near_long:
        print("  close to a take/stand place but not on it, no enemy in view (seconds per bot): " +
              ", ".join("p%d %d" % (p, s) for p, s in sorted(near_long.items())))
    print("  events: " + ", ".join("%s %d" % kv for kv in sorted(events.items())))


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        report(arg)
