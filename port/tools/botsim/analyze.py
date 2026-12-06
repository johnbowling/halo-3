#!/usr/bin/env python3
"""Turn the "botsim ..." lines of one or more game logs into numbers about how the bots played.

    python port/tools/botsim/analyze.py D:/data/halo3/runs/<tag>/game.log [more logs...] [--json out.json]

The lines are written by port/sdk/online/mp_bots.cpp when HALO3_BOT_SIM=1 (see botsim.py):

    botsim M t=<tick> ev=start|end                      a match started / ended
    botsim K t= p=<player> kills= team= tier= pos= nodes=   score, skill tier (0..3), taste for positions (0..100)
    botsim S t= p= x= y= z= sh= m=<mode> tg= vis= v= d= f=   once a second per living bot: position (1/100 world
                                                        units), shield %, mode, target, enemies in view, how
                                                        good a vantage the spot is (-999 = off the graph),
                                                        distance covered since the last line, firing
    botsim E t= p= ev=<what> a= b=                      something the bot did (death, jump, retreat, dodge, ...)

Ticks are 30 a second and restart with each match.
"""
import json
import re
import sys
from collections import Counter, defaultdict

JUMP_REASONS = {1: "vault", 2: "evade", 3: "grenade", 4: "close fight", 5: "idle", 6: "unstick", 7: "onto a ledge",
                8: "over what stopped it"}
MODES = ["roam", "engage", "chase", "retreat", "hold"]
PAIR = re.compile(r"(\w+)=(-?\w+)")


BRANCHES = {0: "standing", 1: "grenade dodge", 2: "cover run", 3: "to fight spot", 4: "fighting", 5: "unsticking",
            6: "travelling", 7: "closing in"}


def parse(path):
    """Split a log into matches: a list of dicts with the parsed lines of each."""
    matches = []
    cur = None
    vantage_good = None
    with open(path, "r", errors="replace") as f:
        for line in f:
            if line.startswith("mp-bots: positions scored"):
                m = re.search(r"good from (-?\d+)/100", line)
                if m:
                    vantage_good = int(m.group(1))
                    if cur is not None and not cur.get("vantage_set"):
                        cur["vantage_good"] = vantage_good
                        cur["vantage_set"] = True
                continue
            if not line.startswith("botsim "):
                continue
            kind = line[7:].split(" ", 1)[0]  # (S2, SF, SU ... are other lines than S)
            f_ = dict(PAIR.findall(line))
            if kind == "M":
                if f_.get("ev") == "start":
                    cur = {"log": path, "S": [], "E": [], "F": [], "K": {}, "ended": False, "end_tick": 0,
                           "ab": int(f_.get("ab", 0) or 0),
                           "teams": f_.get("teams") == "1", "vantage_good": vantage_good, "nodes": 0}
                    matches.append(cur)
                elif f_.get("ev") == "end" and cur is not None:
                    cur["ended"] = True
                continue
            if cur is None or kind not in ("S", "E", "K", "F"):
                continue
            try:
                t = int(f_["t"])
                p = int(f_["p"])
            except (KeyError, ValueError):
                continue
            if not cur["ended"]:
                cur["end_tick"] = max(cur["end_tick"], t)
            if kind == "K":
                cur["K"][p] = {k: int(v) for k, v in f_.items() if k != "t"}
                cur["nodes"] = max(cur["nodes"], int(f_.get("nodes", 0)))
            elif kind == "S" and not cur["ended"]:
                cur["S"].append({"t": t, "p": p, "x": int(f_["x"]) / 100.0, "y": int(f_["y"]) / 100.0,
                                 "z": int(f_["z"]) / 100.0, "sh": int(f_["sh"]), "m": f_["m"],
                                 "tg": int(f_["tg"]), "vis": int(f_["vis"]), "v": int(f_["v"]),
                                 "d": int(f_["d"]) / 100.0, "f": int(f_["f"])})
            elif kind == "F" and not cur["ended"]:
                try:
                    cur["F"].append({k: int(v) for k, v in f_.items()})
                except ValueError:
                    pass
            elif kind == "E" and not cur["ended"]:
                cur["E"].append({"t": t, "p": p, "ev": f_.get("ev", "?"), "a": int(f_.get("a", 0)),
                                 "b": int(f_.get("b", 0))})
    return [m for m in matches if m["S"]]


def pct(n, d):
    return 100.0 * n / d if d else 0.0


def summarize(match):
    S, E = match["S"], match["E"]
    players = sorted({s["p"] for s in S})
    alive_s = len(S)                      # bot-seconds alive (one S line per living bot per second)
    minutes = alive_s / 60.0
    out = {"log": match["log"], "seconds": match["end_tick"] / 30.0, "players": len(players),
           "nodes": match["nodes"], "bot_minutes": minutes, "ended": match["ended"]}

    ev = Counter(e["ev"] for e in E)
    out["events"] = dict(ev)

    # Time in each mode.
    modes = Counter(s["m"] for s in S)
    out["mode_pct"] = {m: pct(modes.get(m, 0), alive_s) for m in MODES}

    # Movement and use of the map.
    out["speed"] = sum(s["d"] for s in S) / alive_s if alive_s else 0.0     # world units a second
    out["still_pct"] = pct(sum(1 for s in S if s["d"] < 0.3 and s["m"] not in ("hold",)), alive_s)
    zs = sorted(s["z"] for s in S)
    if zs:
        lo, hi = zs[int(len(zs) * 0.05)], zs[int(len(zs) * 0.95)]
        mid = zs[len(zs) // 2]
        out["z_low"], out["z_mid"], out["z_high"] = lo, mid, hi
        span = hi - lo
        out["upper_third_pct"] = pct(sum(1 for z in zs if z > lo + span * 2 / 3), len(zs)) if span > 0.5 else 0.0
    good = match["vantage_good"]
    on_graph = [s for s in S if s["v"] != -999]
    out["off_graph_pct"] = pct(alive_s - len(on_graph), alive_s)
    out["vantage_pct"] = pct(sum(1 for s in on_graph if good is not None and s["v"] >= good), alive_s)
    cells = defaultdict(set)
    for s in S:
        cells[s["p"]].add((int(s["x"] // 4), int(s["y"] // 4)))
    all_cells = set().union(*cells.values()) if cells else set()
    out["cells_all"] = len(all_cells)
    out["cells_per_bot"] = sum(len(c) for c in cells.values()) / len(cells) if cells else 0.0
    # Crowding: how often a bot has another within 4 world units.
    by_tick = defaultdict(list)
    for s in S:
        by_tick[s["t"] // 30].append(s)
    near = total = 0
    for group in by_tick.values():
        for a in group:
            total += 1
            for b in group:
                if b is not a and (a["x"] - b["x"]) ** 2 + (a["y"] - b["y"]) ** 2 < 16.0:
                    near += 1
                    break
    out["crowded_pct"] = pct(near, total)

    # Fighting.
    engaged = [s for s in S if s["tg"] >= 0]
    out["sees_enemy_pct"] = pct(len(engaged), alive_s)
    out["firing_pct_when_seeing"] = pct(sum(s["f"] for s in engaged), len(engaged))
    # Target switches: a new target within 3 s of the last. b = the dropped enemy's shield % (+1000 if it was still
    # in view), -1 if it had died (which is not really a switch).
    switches = [e for e in E if e["ev"] == "switch" and e["b"] >= 0]
    out["switches_per_engaged_min"] = len(switches) / (len(engaged) / 60.0) if engaged else 0.0
    out["switch_in_view"] = sum(1 for e in switches if e["b"] >= 1000)
    out["switch_from_weak"] = sum(1 for e in switches if e["b"] % 1000 <= 35)
    # Why a weak enemy was dropped (the "swhy" event logged with each switch).
    why = {(e["t"], e["p"]): e["a"] for e in E if e["ev"] == "swhy"}
    why_names = {1: "lost them and the hunt was over", 2: "bot was hurt itself", 3: "hunted as long as it does",
                 4: "someone else was shooting it", 5: "someone else was close", 7: "both in view"}
    reasons = Counter()
    for e in switches:
        if e["b"] % 1000 <= 35 and (e["t"], e["p"]) in why:
            reasons[why_names.get(why[(e["t"], e["p"])], "other")] += 1
    out["weak_switch_why"] = dict(reasons)
    # Height against the enemy being fought.
    pos_at = {(s["p"], s["t"] // 30): s for s in S}
    above = below = paired = 0
    for s in engaged:
        other = pos_at.get((s["tg"], s["t"] // 30))
        if other is None:
            continue
        paired += 1
        dz = s["z"] - other["z"]
        above += dz > 0.7
        below += dz < -0.7
    out["above_target_pct"] = pct(above, paired)
    out["below_target_pct"] = pct(below, paired)
    out["perches"] = ev.get("perch", 0)
    deaths = [e for e in E if e["ev"] == "death"]
    out["deaths"] = len(deaths)
    out["deaths_per_bot_min"] = len(deaths) / minutes if minutes else 0.0
    out["death_mode"] = dict(Counter(MODES[e["b"]] if 0 <= e["b"] < len(MODES) else "?" for e in deaths))
    out["deaths_unknown_killer"] = sum(1 for e in deaths if e["a"] < 0)

    # Falls: died well below where it last stood, or after a long time in the air, with nobody to blame.
    falls = [f for f in match.get("F", []) if f.get("k", -1) < 0 and
             (f["gz"] - f["z"] > 250 or f["air"] > 30)]
    out["falls"] = len(falls)
    out["fall_doing"] = dict(Counter(BRANCHES.get(f["br"], "?") for f in falls))
    out["fall_after_jump"] = dict(Counter(JUMP_REASONS.get(f["jr"], "?") for f in falls if f["jt"] - f["air"] <= 6))
    out["fall_spots"] = [(f["gx"] / 100.0, f["gy"] / 100.0, f["gz"] / 100.0, BRANCHES.get(f["br"], "?")) for f in falls]

    # Jumps by reason, per bot-minute.
    jumps = Counter(JUMP_REASONS.get(e["a"], "?") for e in E if e["ev"] == "jump")
    out["jumps"] = dict(jumps)
    out["jumps_per_bot_min"] = sum(jumps.values()) / minutes if minutes else 0.0
    out["stuck_per_bot_min"] = ev.get("stuck", 0) / minutes if minutes else 0.0
    out["stuck_mode"] = dict(Counter(MODES[e["a"]] if 0 <= e["a"] < len(MODES) else "?"
                                     for e in E if e["ev"] == "stuck"))

    # Retreats: how each one ended.
    death_ticks = defaultdict(list)
    for e in deaths:
        death_ticks[e["p"]].append(e["t"])
    ends = Counter()
    for e in E:
        if e["ev"] != "retreat":
            continue
        later = [x for x in E if x["p"] == e["p"] and e["t"] < x["t"] <= e["t"] + 300 and
                 x["ev"] in ("recovered", "no_cover", "death")]
        ends[later[0]["ev"] if later else "timed out"] += 1
    out["retreats"] = sum(ends.values())
    out["retreat_ends"] = dict(ends)

    # Grenade dodges: did the bot live through the next three seconds?
    dodges = [e for e in E if e["ev"] == "dodge"]
    died_after = sum(1 for e in dodges if any(e["t"] < t <= e["t"] + 90 for t in death_ticks[e["p"]]))
    out["dodges"] = len(dodges)
    out["dodge_died"] = died_after

    # Holds.
    out["holds"] = ev.get("hold", 0)

    # Score by skill tier.
    tiers = defaultdict(lambda: {"bots": 0, "kills": 0, "deaths": 0})
    per_player = []
    for p in players:
        k = match["K"].get(p, {})
        d = len(death_ticks[p])
        tier = k.get("tier", -1)
        tiers[tier]["bots"] += 1
        tiers[tier]["kills"] += k.get("kills", 0)
        tiers[tier]["deaths"] += d
        mine = [s for s in S if s["p"] == p]
        per_player.append({"p": p, "tier": tier, "positional": k.get("pos", 0), "kills": k.get("kills", 0),
                           "deaths": d, "hold_pct": pct(sum(1 for s in mine if s["m"] == "hold"), len(mine)),
                           "mean_z": sum(s["z"] for s in mine) / len(mine) if mine else 0.0})
    out["tiers"] = {str(t): v for t, v in sorted(tiers.items())}
    # Experiment halves: odd-numbered players have the behaviours named by `ab` turned off.
    out["ab"] = match.get("ab", 0)
    halves = {}
    for name, want in (("with", 0), ("without", 1)):
        ps = [p for p in per_player if p["p"] % 2 == want]
        halves[name] = {"bots": len(ps), "kills": sum(p["kills"] for p in ps), "deaths": sum(p["deaths"] for p in ps)}
    out["halves"] = halves
    out["per_player"] = per_player
    return out


def fmt_counter(d, order=None):
    keys = order or sorted(d, key=lambda k: -d[k])
    return ", ".join("%s %s" % (k, d[k]) for k in keys if k in d) or "none"


def print_summary(s):
    print("=" * 78)
    print("%s" % s["log"])
    print("  %.0f s of match, %d players, %d waypoints, %s" % (
        s["seconds"], s["players"], s["nodes"], "finished" if s["ended"] else "cut off"))
    print("  time in mode:   " + ", ".join("%s %.0f%%" % (m, s["mode_pct"][m]) for m in MODES))
    print("  movement:       %.2f wu/s average, standing still %.0f%% of the time (holding not counted)" % (
        s["speed"], s["still_pct"]))
    print("  map use:        %d map squares visited in all, %.1f per bot; within 4 wu of another bot %.0f%%" % (
        s["cells_all"], s["cells_per_bot"], s["crowded_pct"]))
    if "z_low" in s:
        print("  height:         5%%..95%% of time between z %.1f and %.1f (middle %.1f); top third %.0f%%" % (
            s["z_low"], s["z_high"], s["z_mid"], s["upper_third_pct"]))
    print("  positions:      on a good vantage %.0f%% of the time, %d holds, off the waypoint graph %.0f%%" % (
        s["vantage_pct"], s["holds"], s["off_graph_pct"]))
    print("  fighting:       enemy in view %.0f%%, firing %.0f%% of that" % (
        s["sees_enemy_pct"], s["firing_pct_when_seeing"]))
    print("  target changes: %.1f per minute with an enemy in view (dropped enemy alive); of those %d while it was"
          " still in view, %d off a weak one" % (
              s["switches_per_engaged_min"], s["switch_in_view"], s["switch_from_weak"]))
    if s.get("weak_switch_why"):
        print("                  why the weak one was dropped: " + ", ".join(
            "%s %d" % (k, v) for k, v in sorted(s["weak_switch_why"].items(), key=lambda kv: -kv[1])))
    print("  high ground:    above the enemy being fought %.0f%% of the time, below %.0f%%; stepped up to higher"
          " ground mid-fight %d times" % (s["above_target_pct"], s["below_target_pct"], s["perches"]))
    print("  deaths:         %d (%.2f per bot-minute); doing what: %s; killer unknown %d" % (
        s["deaths"], s["deaths_per_bot_min"], fmt_counter(s["death_mode"]), s["deaths_unknown_killer"]))
    print("  falls:          %d died falling; moving how when they left the ground: %s; straight after a jump: %s" % (
        s["falls"], fmt_counter(s["fall_doing"]), fmt_counter(s["fall_after_jump"])))
    print("  retreats:       %d -> %s" % (s["retreats"], fmt_counter(s["retreat_ends"])))
    print("  grenade dodges: %d, died within 3 s anyway %d" % (s["dodges"], s["dodge_died"]))
    print("  jumps:          %.2f per bot-minute: %s" % (s["jumps_per_bot_min"], fmt_counter(s["jumps"])))
    print("  stuck:          %.2f per bot-minute: %s" % (s["stuck_per_bot_min"], fmt_counter(s["stuck_mode"])))
    print("  other:          grenades thrown %d, melees %d, pulled up at the edge of the map %d times" % (
        s["events"].get("nade", 0), s["events"].get("melee", 0), s["events"].get("edge", 0)))
    print("  by skill tier:  " + "; ".join(
        "tier %s: %d bots, %d kills, %d deaths" % (t, v["bots"], v["kills"], v["deaths"])
        for t, v in s["tiers"].items()))
    if s.get("ab"):
        names = [n for bit, n in ((1, "retreat"), (2, "grenade dodge"), (4, "evade jump"), (8, "high ground"),
                                  (16, "pursuit")) if s["ab"] & bit]
        h = s["halves"]
        print("  experiment:     %s OFF for odd players. with: %d kills / %d deaths; without: %d kills / %d deaths" % (
            "+".join(names), h["with"]["kills"], h["with"]["deaths"], h["without"]["kills"], h["without"]["deaths"]))
    print("  players:        " + "  ".join(
        "p%d t%d pos%d %d/%d hold%.0f%% z%.1f" % (
            p["p"], p["tier"], p["positional"], p["kills"], p["deaths"], p["hold_pct"], p["mean_z"])
        for p in s["per_player"]))


def report(paths, json_path=None):
    summaries = []
    for path in paths:
        for match in parse(path):
            summaries.append(summarize(match))
    if not summaries:
        print("no match found in: " + ", ".join(paths))
        return summaries
    for s in summaries:
        print_summary(s)
    if json_path:
        with open(json_path, "w") as f:
            json.dump(summaries, f, indent=1)
    return summaries


if __name__ == "__main__":
    args = sys.argv[1:]
    json_path = None
    if "--json" in args:
        i = args.index("--json")
        json_path = args[i + 1]
        del args[i:i + 2]
    if not args:
        sys.exit(__doc__)
    report(args, json_path)
