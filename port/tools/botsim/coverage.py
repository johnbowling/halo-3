#!/usr/bin/env python3
"""Can the bots' own map follow the ways a player went?

    python port/tools/botsim/coverage.py <recorded map file> <bots' own map file> [-v]

The first file holds what the player showed (any graph, any rules); the second is a graph the bots built by
themselves (a simulation's file, with no training in it). Each way the player went between two places is looked
for in the bots' graph: the waypoints nearest its two ends, and a short way between them (three links at most, not
much longer than the straight line). What is not found is ground the builder still gets wrong.
"""
import heapq
import math
import sys

import trainreport


def nearest(nodes, p, reach=1.3):
    best, best_d = -1, reach
    for i, n in enumerate(nodes):
        if n["kind"] == 5 or abs(n["pos"][2] - p[2]) > 1.0:
            continue
        d = math.hypot(n["pos"][0] - p[0], n["pos"][1] - p[1])
        if d < best_d:
            best, best_d = i, d
    return best


def short_way(nodes, a, b, limit, hops=3):
    heap = [(0.0, a, 0)]
    seen = {}
    while heap:
        d, i, h = heapq.heappop(heap)
        if i == b:
            return d
        if seen.get(i, 99) <= h:
            continue
        seen[i] = h
        if h == hops:
            continue
        for j in nodes[i]["nb"]:
            nd = d + math.dist(nodes[i]["pos"], nodes[j]["pos"])
            if nd <= limit:
                heapq.heappush(heap, (nd, j, h + 1))
    return None


def main():
    rec = trainreport.load(sys.argv[1])
    own = trainreport.load(sys.argv[2])
    verbose = "-v" in sys.argv
    counts = {}
    missing = []
    for frm, to, uses, flags in rec["links"]:
        a, b = rec["nodes"][frm]["pos"], rec["nodes"][to]["pos"]
        kind = trainreport.kind_of(rec["nodes"], frm, to, flags & 1)
        c = counts.setdefault(kind, [0, 0, 0])
        c[0] += 1
        na, nb = nearest(own["nodes"], a), nearest(own["nodes"], b)
        if na < 0 or nb < 0:
            c[2] += 1
            missing.append((kind, "no waypoint near", a, b, uses))
            continue
        if na == nb:
            c[1] += 1
            continue
        direct = math.dist(own["nodes"][na]["pos"], own["nodes"][nb]["pos"])
        if short_way(own["nodes"], na, nb, direct * 1.7 + 0.6) is not None:
            c[1] += 1
        else:
            c[2] += 1
            missing.append((kind, "no short way", a, b, uses))
    total = [sum(c[i] for c in counts.values()) for i in range(3)]
    print(f"{len(own['nodes'])} waypoints in the bots' own map; the player went {total[0]} ways: "
          f"{total[1]} the map can follow, {total[2]} it cannot ({100.0 * total[2] / max(total[0], 1):.1f}%)")
    for kind, c in sorted(counts.items(), key=lambda kv: -kv[1][0]):
        print(f"  {kind:18s} {c[0]:4d}  followed {c[1]:4d}  not {c[2]:3d}")
    if verbose:
        for kind, why, a, b, uses in missing:
            print(f"    {kind:18s} {why:17s} uses {uses}  ({a[0]:.2f}, {a[1]:.2f}, {a[2]:.2f}) -> ({b[0]:.2f}, {b[1]:.2f}, {b[2]:.2f})")


if __name__ == "__main__":
    main()
