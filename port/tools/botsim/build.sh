#!/usr/bin/env bash
# Rebuild the Windows game after a change to the bots, stopping at the first error.
#   bash port/tools/botsim/build.sh
# (Run from the repository root, in Git Bash. Needs the scoop LLVM toolchain the Windows build already uses.)
# The build logs go where the simulation runs go (paths.py): HALO3_DEV_DATA/runs, else D:/data/halo3/runs on a
# machine with a D:/data folder, else build-pc/botsim.
set -o pipefail
export PATH="$USERPROFILE/scoop/apps/llvm/current/bin:$PATH"
logs="${HALO3_DEV_DATA:-}"
if [ -z "$logs" ] && [ -d "D:/data" ]; then logs="D:/data/halo3"; fi
if [ -n "$logs" ]; then logs="$logs/runs"; else logs="build-pc/botsim"; fi
mkdir -p "$logs"
export BOTSIM_LOGS="$logs"
if ! ninja -C build-pc/win64 -j4 halo3_sdk > "$logs/ninja.txt" 2>&1; then
    grep -E "error|FAILED" "$logs/ninja.txt" | grep -v "clang++" | head -20
    echo "BUILD FAILED (compile)"
    exit 1
fi
out=$(powershell -NoProfile -Command '$env:PATH = "$env:USERPROFILE\scoop\apps\llvm\current\bin;$env:PATH"; & .\build-pc\win64\rebuild.ps1 > "$env:BOTSIM_LOGS\build.txt"; "exit=$LASTEXITCODE ok=$?"' 2>"$logs/build_err.txt" | tail -1)
echo "$out"
case "$out" in
    *"exit=0 ok=True"*) exit 0 ;;
    *) echo "BUILD FAILED (link)"; exit 1 ;;
esac
