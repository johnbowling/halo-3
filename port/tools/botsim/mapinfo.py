#!/usr/bin/env python3
"""What the bots remember about each map, and what they have learned from watching the trainer play it.

    python port/tools/botsim/mapinfo.py                 the game's own data folder (%LOCALAPPDATA%/halo3/bot_maps)
    python port/tools/botsim/mapinfo.py sim             the simulation's folder (paths.py)
    python port/tools/botsim/mapinfo.py <folder|file>   another folder, or one file

Reads the files written by port/sdk/online/mp_bots.cpp (s_bot_map_file_header, s_bot_waypoint, s_bot_training).
"""
import glob
import os
import struct
import sys

MAPS = {30: "Last Resort", 300: "Construct", 310: "High Ground", 320: "Guardian", 330: "Isolation", 340: "Valhalla",
        350: "Epitaph", 360: "Snowbound", 380: "Narrows", 390: "The Pit", 400: "Sandtrap", 410: "Standoff",
        440: "Longshore", 470: "Avalanche", 480: "Foundry", 490: "Assembly", 500: "Orbital", 520: "Blackout",
        580: "Rat's Nest", 590: "Ghost Town", 600: "Cold Storage", 720: "Heretic", 730: "Sandbox", 740: "Citadel"}
HEADER = 2452
WAYPOINT = 48
TRAIN_LINKS = 6000
MAX_WAYPOINTS = 4096


def show(path):
    data = open(path, "rb").read()
    if len(data) < HEADER or data[:4] != b"BMAP":
        print(f"{os.path.basename(path)}: not a map file")
        return
    (magic, file_version, builder, wp_size, max_n, map_id, layout, engine, matches, count, seeded,
     step) = struct.unpack_from("<IiiiiiIiiiif", data, 0)
    fall_count = struct.unpack_from("<i", data, 76)[0]
    doubt_count = struct.unpack_from("<i", data, 400)[0]
    name = MAPS.get(map_id, f"map {map_id}")
    print(f"{name}  ({os.path.basename(path)}, file v{file_version}, rules v{builder})")
    print(f"  played {matches} time(s); {count} waypoints; {min(fall_count, 16)} fall spot(s) remembered; "
          f"{doubt_count} route(s) bots are unsure of")
    if file_version < 2:
        return
    t = HEADER + count * WAYPOINT
    if len(data) < t + 8 + TRAIN_LINKS * 8 + MAX_WAYPOINTS * 4:
        print("  (training section missing)")
        return
    seconds, link_count = struct.unpack_from("<ii", data, t)
    added = jumped = cannot = uses_total = 0
    for i in range(link_count):
        frm, to, uses, flags, _ = struct.unpack_from("<hhHBB", data, t + 8 + i * 8)
        uses_total += uses
        jumped += bool(flags & 1)
        added += bool(flags & 2)
        cannot += bool(flags & 4)
    visits = struct.unpack_from(f"<{MAX_WAYPOINTS}H", data, t + 8 + TRAIN_LINKS * 8)
    dwell = struct.unpack_from(f"<{MAX_WAYPOINTS}H", data, t + 8 + TRAIN_LINKS * 8 + MAX_WAYPOINTS * 2)
    visited = sum(1 for v in visits[:count] if v)
    if seconds == 0 and link_count == 0:
        print("  training: none yet")
        return
    print(f"  training: watched {seconds // 60} min {seconds % 60} s of play; {link_count} different links travelled "
          f"({uses_total} crossings)")
    print(f"            {added} were new to the map, {jumped} involved a jump, {cannot} bots could not follow")
    print(f"            {visited} of {count} waypoints visited ({100 * visited // max(count, 1)}% of the map); "
          f"stood still {sum(dwell[:count])} s in all, at {sum(1 for d in dwell[:count] if d)} places")


def main():
    target = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.environ.get("LOCALAPPDATA", ""), "halo3", "bot_maps")
    if target == "sim":
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import paths
        target = os.path.join(paths.sim_data(), "bot_maps")
    files = [target] if os.path.isfile(target) else sorted(glob.glob(os.path.join(target, "*.bin")))
    if not files:
        print(f"no map files in {target}")
    marker = os.path.join(target if os.path.isdir(target) else os.path.dirname(target), "trainer.txt")
    print(f"training on this folder's player: {'ON' if os.path.exists(marker) else 'off'}\n")
    for f in files:
        show(f)


if __name__ == "__main__":
    main()
