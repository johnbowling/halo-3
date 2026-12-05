"""How the bots of recorded matches use their weapons, from the play recorder's world samples.

    python port/tools/botsim/botweapons.py [user|sim|<folder>] [--halves]

For every bot seen firing on foot: which weapon it held, how far off the opponent under its crosshair was, and
how that distance sits against the weapon's own ranges (inside the distance its aim assist is complete to, out
to where the reticle stops turning red, or past that). Also what the bots carry, and how often they are zoomed
in when firing far off.

--halves splits the bots into even and odd player numbers: in a simulation run with --ab, the odd ones have the
behaviours under test turned off, so the two columns are with and without.
"""
import os
import sys

import playrec as P


def collect(matches, keep):
    held, fire, zone, zoom = {}, {}, {}, [0, 0]
    kills = []
    for m in matches:
        name = {d: P.weapon_name(w) for d, w in m.weapons.items()}
        selfs = {s["tick"]: s for s in m.selfs}
        team = m.header["team_game"]
        best = {}
        for t, others in m.worlds.items():
            me = selfs.get(t)
            for o in others:
                if not o["state"] & P.O_BOT or not keep(o["abs"]):
                    continue
                best[o["abs"]] = max(best.get(o["abs"], 0), o["kills"])
                if o["state"] & P.O_VEHICLE:
                    continue
                w = name.get(o["weapon"], "none")
                held[w] = held.get(w, 0) + 1
                if not o["state"] & P.O_FIRING:
                    continue
                foes = [p["pos"] for p in others
                        if p is not o and (not team or (p["state"] & P.O_ENEMY) != (o["state"] & P.O_ENEMY))]
                if me is not None and (not team or (o["state"] & P.O_ENEMY)):
                    foes.append(me["pos"])
                eye = (o["pos"][0], o["pos"][1], o["pos"][2] + 0.6)
                aimed = [(P.facing_angle(eye, o["yaw"], o["pitch"], (f[0], f[1], f[2] + 0.4)), f) for f in foes]
                aimed = [a for a in aimed if a[0] < 10.0]
                if not aimed:
                    continue
                d = P.dist(min(aimed)[1], o["pos"])
                fire.setdefault(w, []).append(d)
                tag = m.weapons.get(o["weapon"])
                if tag:
                    zooms, falloff, reach = tag[0], tag[9], tag[8]
                    if zooms:
                        falloff, reach = falloff * tag[6], reach * tag[6]
                        if d > 8.0:
                            zoom[0] += 1
                            zoom[1] += bool(o["state"] & P.O_ZOOMED)
                    z = zone.setdefault(w, [0, 0, 0])
                    z[0 if d <= falloff else (1 if d <= reach else 2)] += 1
        kills += list(best.values())
    return held, fire, zone, zoom, kills


def report(title, data):
    held, fire, zone, zoom, kills = data
    total = sum(held.values()) or 1
    print(title)
    print("  bots %d, kills each (median) %s" % (len(kills), P.median(kills)))
    print("  zoomed when firing past 8: %s" % P.share(zoom[1], zoom[0]))
    all_zone = [sum(z[i] for z in zone.values()) for i in range(3)]
    n = sum(all_zone) or 1
    print("  all firing: %s in full range, %s out to reach, %s past it" %
          tuple(P.share(v, n) for v in all_zone))
    for w in sorted(held, key=lambda k: -held[k])[:10]:
        z = zone.get(w, [0, 0, 0])
        zn = sum(z) or 1
        print("  %-22s held %4.1f%%  fires at %-20s  full %3d%%  edge %3d%%  past %3d%%" %
              (w[:22], 100.0 * held[w] / total, P.quart(fire.get(w, [])),
               100 * z[0] // zn, 100 * z[1] // zn, 100 * z[2] // zn))


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    folder = P.folder_of(args[0] if args else "user")
    matches = P.load(folder)
    if not matches:
        print("no recordings in", folder)
        return 1
    if "--halves" in sys.argv:
        report("even-numbered bots (behaviours on)", collect(matches, lambda a: a % 2 == 0))
        report("odd-numbered bots (behaviours under test off)", collect(matches, lambda a: a % 2 == 1))
    else:
        report("bots in %s" % folder, collect(matches, lambda a: True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
