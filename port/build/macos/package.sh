#!/usr/bin/env bash
# Assemble a Finder app from the selected macOS build and a matching MoltenVK.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
architecture=$(uname -m)
case ${1:-} in
  --arm64|--x86_64) architecture=${1#--}; shift ;;
esac
case "$architecture" in
  arm64) game_name=halo3-arm64; odin_target=darwin_arm64 ;;
  x86_64) game_name=halo3; odin_target=darwin_amd64 ;;
  *) echo "package.sh: unsupported architecture $architecture" >&2; exit 1 ;;
esac
destination=${1:?usage: package.sh [--arm64 | --x86_64] /path/to/Halo 3.app}
case "$destination" in
  *.app) ;;
  *) echo "package.sh: destination must end in .app" >&2; exit 1 ;;
esac
if [ -e "$destination" ] || [ -L "$destination" ]; then
    echo "package.sh: destination already exists: $destination" >&2
    exit 1
fi
output=${OUT_DIR:-$repo/build-pc/macos}
tools=${TOOLS_DIR:-$output/tools-$architecture}
if [ -z "${TOOLS_DIR:-}" ] &&
   lipo -verify_arch "$architecture" "$output/tools/xex2pe" 2>/dev/null &&
   lipo -verify_arch "$architecture" "$output/tools/shaderpack" 2>/dev/null; then
    tools=$output/tools
fi
game=$output/$game_name
moltenvk=$output/lib/libMoltenVK.dylib
lipo -verify_arch "$architecture" "$game"
lipo -verify_arch "$architecture" "$moltenvk"
mkdir -p "$tools"
for tool in xex2pe shaderpack; do
    if [ ! -x "$tools/$tool" ]; then
        odin build "$repo/port/tools/$tool" -target:"$odin_target" -out:"$tools/$tool" -o:speed
    fi
    lipo -verify_arch "$architecture" "$tools/$tool"
done

mkdir -p "$(dirname "$destination")"
staging=$(mktemp -d "$(dirname "$destination")/.halo3-package.XXXXXX")
trap 'rm -r -- "$staging"' EXIT
app=$staging/Halo3.app
contents=$app/Contents
mkdir -p "$contents/MacOS" "$contents/Frameworks" "$contents/Resources/Tools"
cp "$game" "$contents/MacOS/halo3-game"
cp "$moltenvk" "$contents/Frameworks/libMoltenVK.dylib"
cp "$tools/xex2pe" "$tools/shaderpack" "$contents/Resources/Tools/"
clang -arch "$architecture" -mmacosx-version-min=14.4 -O2 -fobjc-arc -framework AppKit \
      "$here/launcher.m" -o "$contents/MacOS/Halo3Launcher"

cp "$here/Info.plist" "$contents/Info.plist"
plist=/usr/libexec/PlistBuddy
"$plist" -c 'Add :CFBundleExecutable string Halo3Launcher' "$contents/Info.plist"
"$plist" -c 'Add :CFBundlePackageType string APPL' "$contents/Info.plist"
"$plist" -c 'Add :CFBundleShortVersionString string 0.1.0' "$contents/Info.plist"
"$plist" -c 'Add :CFBundleVersion string 1' "$contents/Info.plist"
"$plist" -c 'Add :LSMinimumSystemVersion string 14.4' "$contents/Info.plist"
"$plist" -c 'Add :NSHighResolutionCapable bool true' "$contents/Info.plist"
if [ -n "${HALO3_PIPELINE_KEYS:-}" ]; then
    keys_name=$(basename "$HALO3_PIPELINE_KEYS")
    case "$keys_name" in
      pipeline_keys.abi6.????????.bin) cp "$HALO3_PIPELINE_KEYS" "$contents/Resources/$keys_name" ;;
      *) echo "package.sh: expected an ABI 6 pipeline key file" >&2; exit 1 ;;
    esac
fi

identity=${SIGN_IDENTITY:--}
for nested in "$contents/Frameworks/libMoltenVK.dylib" "$contents/Resources/Tools/"*; do
    codesign --force --sign "$identity" "$nested"
done
codesign --force --sign "$identity" --entitlements "$here/entitlements.plist" "$contents/MacOS/halo3-game"
codesign --force --sign "$identity" "$app"
codesign --verify --deep --strict "$app"
mv "$app" "$destination"
echo "package.sh: $destination"
