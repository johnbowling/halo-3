#!/usr/bin/env python3
"""What the bots' link test makes of each way the player went, and of each link bots gave up on.

    python port/tools/botsim/linkdiag.py <run>/game.log [-v]

Needs a simulation started on a map that has training in its file (copy the player's file from
%LOCALAPPDATA%/halo3/bot_maps into the simulation's bot_maps folder first, and take it out again afterwards). The
game then writes a "botsim L" line for every recorded link and a "botsim Q" line for every doubt
(bot_train_log_links in port/sdk/online/mp_bots.cpp). coverage.py answers the wider question (can the bots' own
map follow the player at all); this one shows why single links are refused.
"""
import collections
import math
import sys

WHY = {0: "ok", 1: "out of range", 5: "no floor under it", 44: "a floor in between", 41: "blocked", 42: "a third thing to jump",
       43: "no room over a step", 6: "too high or steep"}


def fields(parts):
    return {p.split("=")[0]: int(p.split("=")[1]) for p in parts if "=" in p}


def main():
    verbose = "-v" in sys.argv
    lines = [l.split() for l in open(sys.argv[1], errors="replace") if l.startswith("botsim L") or l.startswith("botsim Q")]
    links = [p for p in lines if p[1] == "L"]
    doubts = [p for p in lines if p[1] == "Q"]
    groups = (("links the bots' map had", lambda k: not k["flags"] & 2),
              ("new, walked", lambda k: k["flags"] & 2 and not k["flags"] & 1),
              ("new, with a jump", lambda k: k["flags"] & 2 and k["flags"] & 1))
    print(f"{len(links)} recorded links")
    for label, pick in groups:
        tally = collections.Counter()
        for p in links:
            k = fields(p)
            if pick(k):
                tally[WHY[k["why"]] + ("" if k["ab"] or k["why"] else " (not this way round)")] += 1
        print(f"  {label}: " + (", ".join(f"{w} {n}" for w, n in tally.most_common()) or "none"))
    if verbose:
        for p in links:
            k = fields(p)
            if not k["flags"] & 2:
                continue
            a = [int(x) / 100 for x in p[4:7]]
            b = [int(x) / 100 for x in p[7:10]]
            print(f"    {p[2]:>4}->{p[3]:<4} {math.dist(a[:2], b[:2]):.2f} long, {b[2] - a[2]:+.2f} up, used {k['uses']}, "
                  f"{'jump, ' if k['flags'] & 1 else ''}{WHY[k['why']]} at step {k['at']}  ({a[0]:.2f}, {a[1]:.2f}, {a[2]:.2f})")
    print(f"{len(doubts)} things bots gave up on")
    for p in doubts:
        k = fields(p)
        a = [int(x) / 100 for x in p[4:7]]
        if p[3] == "-1":
            print(f"    waypoint {p[2]} ({a[0]:.2f}, {a[1]:.2f}, {a[2]:.2f})")
            continue
        b = [int(x) / 100 for x in p[7:10]]
        print(f"    {p[2]:>4}->{p[3]:<4} {math.dist(a[:2], b[:2]):.2f} long, {b[2] - a[2]:+.2f} up, in {k['matches']} match(es), "
              f"player used it {k['walked']} time(s), link test says {WHY[k['why']]}")


if __name__ == "__main__":
    main()
