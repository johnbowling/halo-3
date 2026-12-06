#!/usr/bin/env python3
"""What happened in a playtest, match by match, from the game's playtest log.

    python port/tools/botsim/playlog.py                       (the newest log in D:/data/halo3/playlogs)
    python port/tools/botsim/playlog.py <play_NNNN.log> [--split DIR]

The game writes the log when the data folder holds a file named bot_logs.on (see bot_play_log_on in
port/sdk/online/mp_bots.cpp). It holds the same "botsim" lines a simulation does, for every match of the session:
    M   a match starting / ending (engine, map)        V   what the game type pays, as the bots read it
    GS  the game state once a second (score, time, hill)  IT  each flag, bomb, ball once a second
    H   each person playing, once a second             W   each vehicle and how far it is on the bots' map
    S   each bot once a second (place, mode, task)     S2  ... where it was going, route found or not, why
    E   things bots did (focus, retreat, stuck, noroute, objhold, blocked, cutoff, galert, death, ...)
--split DIR also writes each match to its own file there, for the other scripts (analyze.py, taskshare.py, ...).
"""
import collections
import glob
import os
import re
import sys

PAIR = re.compile(r"(\w+)=(-?[\w,:]+)")
ENGINES = {0: "none", 1: "Capture the Flag", 2: "Slayer", 3: "Oddball", 4: "King of the Hill", 5: "Forge",
           6: "VIP", 7: "Juggernaut", 8: "Territories", 9: "Assault", 10: "Infection"}
MAPS = {30: "Last Resort", 300: "Construct", 310: "High Ground", 320: "Guardian", 330: "Isolation", 340: "Valhalla",
        350: "Epitaph", 360: "Snowbound", 380: "Narrows", 390: "The Pit", 400: "Sandtrap", 410: "Standoff",
        440: "Longshore", 470: "Avalanche", 480: "Foundry", 490: "Assembly", 500: "Orbital", 520: "Blackout",
        580: "Rat's Nest", 590: "Ghost Town", 600: "Cold Storage", 720: "Heretic", 730: "Sandbox", 740: "Citadel"}
TASKS = {0: "none", 1: "take", 2: "carry", 3: "stand", 4: "guard", 5: "escort", 6: "hunt", 7: "board"}
FOCUS = {0: "free", 1: "objective", 2: "fight"}
BRANCH = {0: "idle", 1: "dodge", 2: "cover run", 3: "fight spot", 4: "fight", 5: "unstick", 6: "travel/hold",
          7: "close by route", 8: "objective under fire"}


def fields(line):
    return dict(PAIR.findall(line))


def num(d, k, default=0):
    try:
        return int(d.get(k, default))
    except ValueError:
        return default


def split_matches(path):
    matches, cur = [], None
    for line in open(path, errors="ignore"):
        if line.startswith("botsim M") and "ev=start" in line:
            cur = [line]
            matches.append(cur)
        elif cur is not None:
            cur.append(line)
    return matches


def pct(a, b):
    return "%d%%" % (100 * a // b) if b else "-"


def report(lines, n):
    head = fields(lines[0])
    engine, mapid = num(head, "engine", -1), num(head, "map", -1)
    S = [fields(l) for l in lines if l.startswith("botsim S ")]
    S2 = {(d.get("t"), d.get("p")): d for d in (fields(l) for l in lines if l.startswith("botsim S2 "))}
    E = [fields(l) for l in lines if l.startswith("botsim E ")]
    GS = [fields(l) for l in lines if l.startswith("botsim GS ")]
    IT = [fields(l) for l in lines if l.startswith("botsim IT ")]
    H = [fields(l) for l in lines if l.startswith("botsim H ")]
    W = [fields(l) for l in lines if l.startswith("botsim W ")]
    V = [fields(l) for l in lines if l.startswith("botsim V ")]
    K = [fields(l) for l in lines if l.startswith("botsim K ")]
    ticks = max([num(d, "t") for d in S] or [0])
    print("=" * 100)
    print("Match %d: %s on %s, %d s, %s" % (n, ENGINES.get(engine, engine), MAPS.get(mapid, mapid), ticks // 30,
                                          "teams" if head.get("teams") == "1" else "free-for-all"))
    if V:
        v = V[0]
        print("  game type as the bots read it: kill share %s%%, kills pay %s/min, objective %s/min, score to win %s, "
              "time limit %s min" % (v.get("ks"), num(v, "k") / 100, num(v, "o") / 100, v.get("stw"), v.get("minutes")))
    # Final scores.
    last = {}
    for d in K:
        last[d.get("p")] = d
    if last:
        rows = sorted(last.values(), key=lambda d: -num(d, "score"))
        humans = {d.get("p") for d in H} | {d.get("p") for d in rows if d.get("human") == "1"}
        print("  final scores (score, kills-deaths): " + ", ".join(
            "%s%s(t%s) %s, %s-%s" % ("YOU p" if d.get("p") in humans else "p", d.get("p"), d.get("team"), d.get("score"),
                                     d.get("rk", "?"), d.get("rd", "?")) for d in rows))
    if GS:
        g = GS[-1]
        print("  last game state: %s" % " ".join("%s=%s" % (k, g[k]) for k in ("tl", "stw", "holder", "held", "sc") if k in g))
        if any(d.get("hill") == "1" for d in GS):
            held = collections.Counter(d.get("holder") for d in GS if d.get("hill") == "1")
            tot = sum(held.values())
            print("  hill: nobody %s, contested %s, held by side: %s" % (
                pct(held.get("-1", 0), tot), pct(held.get("-2", 0), tot),
                ", ".join("%s %s" % (k, pct(c, tot)) for k, c in held.most_common() if k not in ("-1", "-2"))))
    if IT:
        st = collections.Counter((d.get("id"), d.get("st")) for d in IT)
        ids = sorted({d.get("id") for d in IT})
        for i in ids:
            on = collections.Counter(d.get("on") for d in IT if d.get("id") == i and d.get("st") != "2")
            print("  item %s: home %ss, dropped %ss, carried %ss; resting on object: %s" % (
                i, st.get((i, "0"), 0), st.get((i, "1"), 0), st.get((i, "2"), 0),
                ", ".join("%s %ss" % (k, c) for k, c in on.most_common(3))))
    # The person.
    if H:
        hp = collections.defaultdict(list)
        for d in H:
            hp[d.get("p")].append(d)
        for p, rows in hp.items():
            deaths = sum(1 for a, b in zip(rows, rows[1:]) if a.get("alive") == "1" and b.get("alive") == "0")
            inveh = sum(1 for d in rows if d.get("veh") != "-1")
            print("  you (p%s): %d deaths seen, %ss in a vehicle" % (p, deaths, inveh))
    # The bots.
    total = len(S)
    if total:
        task = collections.Counter(num(d, "tk") // 10 for d in S)
        focus = collections.Counter(num(d, "fo") for d in S if "fo" in d)
        br = collections.Counter(num(d, "br") for d in S)
        print("  bot time by task: " + ", ".join("%s %s" % (TASKS.get(k, k), pct(c, total)) for k, c in task.most_common()))
        if focus:
            print("  bot focus:        " + ", ".join("%s %s" % (FOCUS.get(k, k), pct(c, total)) for k, c in focus.most_common()))
        print("  what moved them:  " + ", ".join("%s %s" % (BRANCH.get(k, k), pct(c, total)) for k, c in br.most_common(7)))
        on_it = sum(1 for d in S if num(d, "tk") // 10 in (1, 3) and 0 <= num(d, "td", 99999) < 250)
        obj = sum(1 for d in S if num(d, "tk") // 10 in (1, 3))
        if obj:
            print("  take/stand time on the spot (2.5 wu): %s" % pct(on_it, obj))
        if S2:
            rs = collections.Counter(d.get("rs") for d in S2.values())
            ret = collections.Counter(d.get("ret") for d in S2.values())
            n2 = len(S2)
            print("  routes: to the target %s, only as near as it goes %s, none %s; retreating %s (running to cover %s)" % (
                pct(rs.get("1", 0), n2), pct(rs.get("2", 0), n2), pct(rs.get("3", 0), n2),
                pct(ret.get("1", 0) + ret.get("2", 0), n2), pct(ret.get("2", 0), n2)))
            gaps = [num(d, "ug") for d in S2.values() if num(d, "ug", -1) >= 0]
            if gaps:
                gaps.sort()
                print("  objective out of reach: %d bot-seconds, gap median %.1f wu" % (len(gaps), gaps[len(gaps) // 2] / 100))
    ev = collections.Counter(d.get("ev") for d in E)
    keys = ["death", "retreat", "recovered", "stuck", "blocked", "noroute", "objhold", "cutoff", "galert", "focus",
            "take", "near", "venter", "vleave", "objon", "objcut", "objoff"]
    print("  events: " + ", ".join("%s %d" % (k, ev[k]) for k in keys if ev[k]))
    # Vehicles: what the bots made of them, last report each.
    if W:
        lastw = {}
        for d in W:
            lastw[d.get("v")] = d
        print("  vehicles (last seen): " + "; ".join(
            "v%s type %s r%.1f %s stage %s nodes %s/%s linked cuts %s" % (
                d.get("v"), d.get("type"), num(d, "r") / 100, "moving" if num(d, "spd") > 50 else "still", d.get("stage"),
                d.get("linked"), d.get("nodes"), d.get("cuts")) for d in lastw.values()))
    why = [d for d in E if d.get("ev") == "objwhy"]
    if why:
        d = why[-1]
        a, b = num(d, "a"), num(d, "b")
        print("  vehicle floors turned down: too steep %d, no headroom %d, no room %d, too close %d" % (
            a // 1000, a % 1000, b // 1000, b % 1000))
    # Stuck places, the most common.
    by_p = collections.Counter(d.get("p") for d in E if d.get("ev") == "stuck")
    if by_p:
        print("  stuck by bot: " + ", ".join("p%s %d" % kv for kv in by_p.most_common(6)))


def main():
    args = [a for a in sys.argv[1:]]
    split_dir = None
    if "--split" in args:
        i = args.index("--split")
        split_dir = args[i + 1]
        del args[i:i + 2]
    if args:
        path = args[0]
    else:
        logs = sorted(glob.glob("D:/data/halo3/playlogs/play_*.log"))
        if not logs:
            print(__doc__)
            return 1
        path = logs[-1]
    print(path)
    matches = split_matches(path)
    for n, lines in enumerate(matches, 1):
        report(lines, n)
        if split_dir:
            os.makedirs(split_dir, exist_ok=True)
            open(os.path.join(split_dir, "m%d.log" % n), "w").writelines(lines)
    return 0


if __name__ == "__main__":
    sys.exit(main())
