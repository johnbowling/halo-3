#!/usr/bin/env python3
"""What the bots did with vehicles in a simulation run.

    python port/tools/botsim/vehicles.py D:/data/halo3/runs/<tag>/game.log [more logs...]

Reads the "botsim" lines written by port/sdk/online/mp_bots_vehicles.inl:
    V   one line for each kind of vehicle on the map (type, size, seats)
    VG  how many links of the bots' map a vehicle can be driven along
    E   ev=vwant (set off for a seat), venter, vleave (why), vout, vstuck, vgiveup, vboard
    S   once a second for each bot; br=21 driving, 22 at a gun, 23 riding, 24 fighting from the wheel, 25 running
        someone over; vt the vehicle's type, vs its speed, vr waypoints left on the route
"""
import collections
import re
import sys

PAIR = re.compile(r"(\w+)=(-?\w+)")
TYPES = {0: "Scorpion", 1: "Warthog/Mongoose", 3: "Ghost/Wraith", 4: "Banshee", 5: "turret", 6: "Wraith", 7: "Hornet",
         8: "Chopper", -1: "?", 11: "?"}
ROLES = {1: "driver", 2: "gunner", 3: "passenger", 4: "boarding"}
WHY = {1: "on its roof", 2: "no driver", 3: "job on foot here", 4: "stuck", 5: "end of the road", 6: "enemy close, no gun", 8: "it was a wreck",
       7: "nowhere to drive to", 9: "bailout"}


def fields(line):
    return {k: v for k, v in PAIR.findall(line)}


def num(d, key, default=0):
    try:
        return int(d.get(key, default))
    except ValueError:
        return default


def report(path):
    kinds = []
    graph = None
    events = collections.Counter()
    wants = collections.Counter()
    enters = collections.Counter()
    leaves = collections.Counter()
    stuck = collections.Counter()
    seconds = collections.Counter()      # by branch
    by_type = collections.Counter()      # seconds driving by vehicle type
    by_bot = collections.Counter()
    drive_speed = []
    drive_still = 0
    drive_firing = 0
    fight_seconds = 0
    total = 0
    bots = set()
    rides = []                           # how long each stay in a vehicle lasted (ticks)
    first_enter = None
    for line in open(path, errors="ignore"):
        if line.startswith("botsim V def="):
            kinds.append(fields(line))
        elif line.startswith("botsim VG"):
            graph = fields(line)
        elif line.startswith("botsim E"):
            d = fields(line)
            ev = d.get("ev", "")
            if not ev.startswith("v"):
                continue
            events[ev] += 1
            a, b = num(d, "a"), num(d, "b")
            if ev == "vwant":
                wants[(a, b)] += 1
            elif ev == "venter":
                enters[(a, b)] += 1
                if first_enter is None:
                    first_enter = num(d, "t")
            elif ev == "vleave":
                leaves[a] += 1
            elif ev == "vout":
                rides.append(b)
            elif ev == "vstuck":
                stuck[b] += 1
        elif line.startswith("botsim S "):
            d = fields(line)
            total += 1
            bots.add(d.get("p"))
            br = num(d, "br")
            if 21 <= br <= 25:
                seconds[br] += 1
                by_bot[d.get("p")] += 1
                if br in (21, 24, 25):
                    by_type[num(d, "vt", -1)] += 1
                    vs = num(d, "vs") / 100.0
                    drive_speed.append(vs)
                    if vs < 0.5:
                        drive_still += 1
                    if num(d, "f"):
                        drive_firing += 1
                if br in (24, 25) or (br == 22 and num(d, "f")):
                    fight_seconds += 1

    print("=" * 78)
    print(path)
    if not kinds:
        print("  no vehicles on this map")
        return
    print("  vehicles:       " + "; ".join(
        "%s (size %.1f, %s, seats %s)" % (TYPES.get(num(k, "type"), "type %s" % k.get("type")),
                                           num(k, "r") / 100.0, "wide" if num(k, "cls") >= 2 else "narrow",
                                           k.get("seats", "")) for k in kinds))
    if graph:
        links = num(graph, "wide") + num(graph, "narrow") + num(graph, "none")
        print("  drivable map:   %d%% of links for wide vehicles, %d%% for narrow ones (ready at %d s)" % (
            100 * num(graph, "wide") // max(links, 1),
            100 * (num(graph, "wide") + num(graph, "narrow")) // max(links, 1), num(graph, "t") // 30))
    else:
        print("  drivable map:   never finished being worked out")
    in_vehicle = sum(seconds.values())
    print("  time in them:   %.1f%% of all bot time (driving %d s, at a gun %d s, riding %d s, fighting from the wheel %d s, "
          "running someone over %d s); %d of %d bots used one" % (
              100.0 * in_vehicle / max(total, 1), seconds[21], seconds[22], seconds[23], seconds[24], seconds[25],
              len(by_bot), len(bots)))
    print("  set off for:    " + (", ".join("%s %s x%d" % (TYPES.get(t, t), ROLES.get(r, r), n)
                                             for (t, r), n in wants.most_common()) or "nothing"))
    print("  got into:       " + (", ".join("%s %s x%d" % (TYPES.get(t, t), ROLES.get(r, r), n)
                                             for (t, r), n in enters.most_common()) or "nothing") +
          ("; first at %d s" % (first_enter // 30) if first_enter is not None else ""))
    print("  gave up at the door %d times; boarded an enemy's %d times (planted %d); seat-swapped %d; secondary shots %d" % (
        events["vgiveup"], sum(v for (_, r), v in enters.items() if r == 4),
        events["vplant"], events["vswap"], events["vsec"]))
    if drive_speed:
        drive_speed.sort()
        print("  driving:        %.1f wu/s average, %.1f middle, standing still %d%% of the time, firing %d%%" % (
            sum(drive_speed) / len(drive_speed), drive_speed[len(drive_speed) // 2],
            100 * drive_still // len(drive_speed), 100 * drive_firing // len(drive_speed)))
        print("  at the wheel of: " + ", ".join("%s %d s" % (TYPES.get(t, t), n) for t, n in by_type.most_common()))
    print("  stuck:          %d times (%s)" % (events["vstuck"], ", ".join(
        "%s %d" % (TYPES.get(t, t), n) for t, n in stuck.most_common()) or "-"))
    print("  got out:        " + (", ".join("%s %d" % (WHY.get(w, w), n) for w, n in leaves.most_common()) or "never"))
    if rides:
        rides.sort()
        print("  a stay lasted:  middle %d s, longest %d s, %d under 5 s" % (
            rides[len(rides) // 2] // 30, rides[-1] // 30, sum(1 for r in rides if r < 150)))


def main():
    logs = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not logs:
        print(__doc__)
        return 1
    for path in logs:
        report(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
