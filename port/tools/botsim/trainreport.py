#!/usr/bin/env python3
"""How the trainer played each map, compared with what the bots worked out for themselves.

    python port/tools/botsim/trainreport.py                 the game's own data folder (%LOCALAPPDATA%/halo3/bot_maps)
    python port/tools/botsim/trainreport.py sim             the simulation's folder (paths.py)
    python port/tools/botsim/trainreport.py <folder|file>

mapinfo.py gives the short version (how much is recorded). This one asks what the recording says: how fast and
how high the player moves, whether they go where the bots think the good positions are, what kind of links they
used that the bots' own mapping had turned down, and whether the links bots gave up on are ones a player walks.
Reads the files written by port/sdk/online/mp_bots.cpp (s_bot_map_file_header, s_bot_waypoint, s_bot_training).
"""
import glob
import math
import os
import struct
import sys

from mapinfo import HEADER, MAPS, MAX_WAYPOINTS, TRAIN_LINKS, WAYPOINT

RUN_SPEED = 2.25  # world units a second, a Spartan at a run


def load(path):
    data = open(path, "rb").read()
    if len(data) < HEADER or data[:4] != b"BMAP":
        return None
    (magic, file_version, builder, wp_size, max_n, map_id, layout, engine, matches, count, seeded,
     step) = struct.unpack_from("<IiiiiiIiiiif", data, 0)
    if file_version < 2 or wp_size != WAYPOINT:
        return None
    m = {"path": path, "map_id": map_id, "matches": matches, "count": count, "seeded": seeded, "step": step}
    m["vantage_good"] = struct.unpack_from("<f", data, 72)[0]
    falls = min(struct.unpack_from("<i", data, 76)[0], 16)
    m["falls"] = [struct.unpack_from("<3f", data, 80 + i * 12) for i in range(falls)]
    doubts = min(struct.unpack_from("<i", data, 400)[0], 256)
    m["doubts"] = [struct.unpack_from("<4h", data, 404 + i * 8) for i in range(doubts)]
    nodes = []
    for i in range(count):
        o = HEADER + i * WAYPOINT
        x, y, z = struct.unpack_from("<3f", data, o)
        nb = struct.unpack_from("<14h", data, o + 12)
        n_count, kind, sight, vantage = struct.unpack_from("<BBhf", data, o + 40)
        nodes.append({"pos": (x, y, z), "nb": nb[:n_count], "kind": kind, "sight": sight, "vantage": vantage})
    m["nodes"] = nodes
    t = HEADER + count * WAYPOINT
    if len(data) < t + 8 + TRAIN_LINKS * 8 + MAX_WAYPOINTS * 4:
        return None
    m["seconds"], link_count = struct.unpack_from("<ii", data, t)
    m["links"] = [struct.unpack_from("<hhHBB", data, t + 8 + i * 8)[:4] for i in range(link_count)]
    m["visits"] = struct.unpack_from(f"<{count}H", data, t + 8 + TRAIN_LINKS * 8)
    m["dwell"] = struct.unpack_from(f"<{count}H", data, t + 8 + TRAIN_LINKS * 8 + MAX_WAYPOINTS * 2)
    return m


def kind_of(nodes, frm, to, jumped):
    a, b = nodes[frm]["pos"], nodes[to]["pos"]
    dz = b[2] - a[2]
    if jumped:
        return "jump up" if dz > 0.4 else "jump down" if dz < -0.4 else "jump across"
    return "walk up" if dz > 0.4 else "drop down" if dz < -0.4 else "walk on the level"


def tally(names):
    out = {}
    for n in names:
        out[n] = out.get(n, 0) + 1
    return ", ".join(f"{k} {v}" for k, v in sorted(out.items(), key=lambda kv: -kv[1])) or "none"


def report(m):
    nodes, visits, links = m["nodes"], m["visits"], m["links"]
    name = MAPS.get(m["map_id"], f"map {m['map_id']}")
    secs = max(m["seconds"], 1)
    print(f"{name}: {secs // 60} min {secs % 60} s watched over {m['matches']} match(es)")
    if not links:
        print("  no training yet\n")
        return
    live = [i for i, n in enumerate(nodes) if n["kind"] != 5]
    total_visits = sum(visits) or 1

    # How much of the time on the move.
    dist = 0.0
    for frm, to, uses, flags in links:
        dist += uses * math.dist(nodes[frm]["pos"], nodes[to]["pos"])
    print(f"  movement:   {dist / secs:.2f} world units a second along known routes "
          f"({100 * dist / secs / RUN_SPEED:.0f}% of flat-out running); stood still {sum(m['dwell'])} s")

    # Where: spread, height, and whether it matches the bots' idea of a good position.
    order = sorted(live, key=lambda i: -visits[i])
    top = order[:max(len(live) // 10, 1)]
    seen = sum(1 for i in live if visits[i])
    print(f"  where:      {100 * seen // len(live)}% of the map visited; the busiest tenth of it took "
          f"{100 * sum(visits[i] for i in top) // total_visits}% of the visits")
    by_height = sorted(live, key=lambda i: nodes[i]["pos"][2])
    rank = {i: r / max(len(live) - 1, 1) for r, i in enumerate(by_height)}
    mean_rank = sum(rank[i] * visits[i] for i in live) / total_visits
    print(f"  height:     the average visit was higher than {100 * mean_rank:.0f}% of the map "
          f"(50% would be no preference)")
    good = [i for i in live if nodes[i]["vantage"] >= m["vantage_good"]]
    if good:
        share_nodes = len(good) / len(live)
        share_visits = sum(visits[i] for i in good) / total_visits
        print(f"  positions:  the bots rate {100 * share_nodes:.0f}% of the map a good position; "
              f"{100 * share_visits:.0f}% of the player's visits were there")
    sight_all = sum(nodes[i]["sight"] for i in live) / len(live)
    sight_player = sum(nodes[i]["sight"] * visits[i] for i in live) / total_visits
    print(f"  sightlines: open view where the player went {sight_player:.0f}/100, map average {sight_all:.0f}/100")

    # Jumps.
    jump_links = [l for l in links if l[3] & 1]
    jump_uses = sum(l[2] for l in jump_links)
    print(f"  jumps:      {jump_uses} to get somewhere ({60.0 * jump_uses / secs:.1f} a minute): "
          f"{tally(kind_of(nodes, l[0], l[1], True) for l in jump_links)}")

    # What the bots' own mapping had missed.
    added = [l for l in links if l[3] & 2]
    print(f"  new links:  {len(added)} of {len(links)} links used were not in the bots' map: "
          f"{tally(kind_of(nodes, l[0], l[1], l[3] & 1) for l in added)}")
    trail = sum(1 for i in range(m["seeded"], m["count"]) if nodes[i]["kind"] == 3)
    if trail:
        print(f"              plus {trail} waypoint(s) added where the map had none")

    # Links the bots gave up on.
    used = {(l[0], l[1]) for l in links} | {(l[1], l[0]) for l in links}
    link_doubts = [d for d in m["doubts"] if d[1] >= 0]
    walked = sum(1 for d in link_doubts if (d[0], d[1]) in used)
    print(f"  bot doubts: bots gave up on {len(link_doubts)} link(s) and {len(m['doubts']) - len(link_doubts)} "
          f"waypoint(s); the player walked {walked} of those links without trouble")
    if m["falls"]:
        print("  bot falls:  " + "; ".join(f"({x:.1f}, {y:.1f}, {z:.1f})" for x, y, z in m["falls"]))
    print()


def main():
    target = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.environ.get("LOCALAPPDATA", ""), "halo3", "bot_maps")
    if target == "sim":
        import paths
        target = os.path.join(paths.sim_data(), "bot_maps")
    files = [target] if os.path.isfile(target) else sorted(glob.glob(os.path.join(target, "*.bin")))
    shown = 0
    for f in files:
        m = load(f)
        if m:
            report(m)
            shown += 1
    if not shown:
        print(f"no map files with training in {target}")


if __name__ == "__main__":
    main()
