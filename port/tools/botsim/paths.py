"""Where the bot simulations keep their data, so it stays off the system drive.

    <root>/sim     the simulated game's own data folder (its profile, caches and remembered maps: HALO3_DATA)
    <root>/runs    one folder per run (game.log, screenshots), plus the build logs

<root> is HALO3_DEV_DATA when that is set, else D:\\data\\halo3 on a machine that has a D:\\data folder. Anywhere
else the old places are used: %LOCALAPPDATA%/halo3_botsim and build-pc/botsim in the repository.
build.sh picks its log folder by the same rule.
"""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "..", "..", ".."))


def dev_root():
    root = os.environ.get("HALO3_DEV_DATA", "")
    if root:
        return root
    if os.path.isdir("D:\\data"):
        return "D:\\data\\halo3"
    return ""


def sim_data():
    root = dev_root()
    if root:
        return os.path.join(root, "sim")
    return os.path.join(os.environ.get("LOCALAPPDATA", ""), "halo3_botsim")


def runs():
    root = dev_root()
    if root:
        return os.path.join(root, "runs")
    return os.path.join(REPO, "build-pc", "botsim")


if __name__ == "__main__":
    print("simulation data:", sim_data())
    print("runs and logs:  ", runs())
