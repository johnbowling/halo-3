#!/usr/bin/env python3
"""How the bots played the game type in a simulation run (flags, bombs, balls, hills, territories, VIPs).

    python port/tools/botsim/objective.py D:/data/halo3/runs/<tag>/game.log [more logs...]

Reads the "botsim" lines written by port/sdk/online/mp_bots.cpp:
    R   every ten seconds: the game type (engine) and each team's score
    K   every ten seconds for each player: its own score
    E   ev=task a=<kind*10+weight> (what the bot is doing for the game type changed), ev=take (picked up the flag,
        bomb or ball), ev=near (stood by it without being offered it)
    S   once a second for each bot: tk=<kind*10+weight> td=<distance to it, x100>
"""
import collections
import re
import sys

PAIR = re.compile(r"(\w+)=(-?\w+)")
ENGINES = {1: "Capture the Flag", 2: "Slayer", 3: "Oddball", 4: "King of the Hill", 6: "VIP", 7: "Juggernaut",
           8: "Territories", 9: "Assault", 10: "Infection"}
KINDS = {0: "nothing (fighting)", 1: "going for it", 2: "carrying it", 3: "standing in the area", 4: "guarding",
         5: "escorting", 6: "hunting the carrier", 7: "walking to a vehicle"}


def fields(line):
    return {k: v for k, v in PAIR.findall(line)}


def num(d, key, default=0):
    try:
        return int(d.get(key, default))
    except ValueError:
        return default


def report(path):
    engine = None
    scores = []                # (tick, s0, s1)
    player_score = {}
    team_of = {}
    kind_seconds = collections.Counter()
    weight2 = 0
    total = 0
    takes = 0
    nears = collections.Counter()
    carry_seconds = collections.Counter()
    inside = 0
    stand = 0
    last_tick = 0
    for line in open(path, errors="ignore"):
        if line.startswith("botsim R"):
            d = fields(line)
            engine = num(d, "engine")
            scores.append((num(d, "t"), num(d, "s0"), num(d, "s1")))
        elif line.startswith("botsim K"):
            d = fields(line)
            player_score[d.get("p")] = num(d, "score")
            team_of[d.get("p")] = num(d, "team")
        elif line.startswith("botsim E"):
            d = fields(line)
            if d.get("ev") == "take":
                takes += 1
            elif d.get("ev") == "near":
                nears[num(d, "a")] += 1
        elif line.startswith("botsim S"):
            d = fields(line)
            if "tk" not in d:
                continue
            total += 1
            last_tick = max(last_tick, num(d, "t"))
            tk = num(d, "tk")
            kind_seconds[tk // 10] += 1
            if tk % 10 >= 2:
                weight2 += 1
            if tk // 10 == 2:
                carry_seconds[d.get("p")] += 1
            if tk // 10 == 3:
                stand += 1
                if num(d, "td", 99999) < 250:
                    inside += 1

    print("=" * 78)
    print(path)
    print("  game type:      %s, %d s of match" % (ENGINES.get(engine, "free-for-all or unknown (%s)" % engine),
                                                   last_tick // 30))
    if scores:
        t, s0, s1 = scores[-1]
        changes = sum(1 for i in range(1, len(scores)) if scores[i][1:] != scores[i - 1][1:])
        first = next((scores[i][0] for i in range(1, len(scores)) if scores[i][1:] != scores[i - 1][1:]), None)
        print("  team scores:    %d - %d (changed in %d of %d ten-second steps%s)" % (
            s0, s1, changes, max(len(scores) - 1, 1), "; first at %d s" % (first // 30) if first is not None else ""))
    if player_score:
        by_team = collections.defaultdict(list)
        for p, sc in player_score.items():
            by_team[team_of.get(p)].append(sc)
        print("  player scores:  " + "; ".join("team %s: %s" % (t, " ".join(str(x) for x in sorted(v, reverse=True)))
                                                for t, v in sorted(by_team.items(), key=lambda kv: str(kv[0]))))
    if total:
        print("  bot time spent: " + ", ".join("%s %d%%" % (KINDS.get(k, k), 100 * n // total)
                                                for k, n in kind_seconds.most_common()))
        print("                  pressing on through fights %d%% of the time" % (100 * weight2 // total))
    print("  picked up:      %d times; stood by it without being offered it %d times (%s)" % (
        takes, sum(nears.values()), ", ".join("offered type %d x%d" % kv for kv in nears.most_common()) or "-"))
    if carry_seconds:
        print("  carrying:       %d s in all by %d bots (longest %d s)" % (
            sum(carry_seconds.values()), len(carry_seconds), max(carry_seconds.values())))
    if stand:
        print("  areas:          on the way to or in one %d s, of that within 2.5 wu of its middle %d%%" % (
            stand, 100 * inside // stand))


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
