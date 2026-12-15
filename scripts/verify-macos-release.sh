#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

verify_app() {
  local app="$1" expected_arch="$2" short build arch
  short=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")
  build=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$app/Contents/Info.plist")
  arch=$(lipo -archs "$app/Contents/MacOS/Hasht")
  [[ "$short" == "${BUILD_VERSION%%-*}" &&
     "$build" == "$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT" &&
     "$arch" == "$expected_arch" ]] || {
    echo "Unexpected bundle version, build number or architecture in $app" >&2
    return 1
  }
  codesign --verify --deep --strict --verbose=2 "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=2 "$app"
}

tmp=$(mktemp -d "${RUNNER_TEMP:?}/hasht-verify.XXXXXX")
mount="$tmp/mount"
mounted=false
cleanup() {
  if [[ "$mounted" == true ]]; then
    hdiutil detach "$mount" || return
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
mkdir "$mount"

for arch in x64 arm64; do
  expected_arch="$arch"
  if [[ "$arch" == x64 ]]; then expected_arch=x86_64; fi
  dmgs=(release/*-"$arch".dmg)
  zips=(release/*-"$arch".zip)
  [[ "${#dmgs[@]}" == 1 && "${#zips[@]}" == 1 ]] || {
    echo "Expected exactly one DMG and ZIP for $arch" >&2
    exit 1
  }

  hdiutil verify "${dmgs[0]}"
  hdiutil attach -readonly -nobrowse -mountpoint "$mount" "${dmgs[0]}"
  mounted=true
  verify_app "$mount/Hasht.app" "$expected_arch"
  hdiutil detach "$mount"
  mounted=false

  ditto -x -k "${zips[0]}" "$tmp/$arch"
  verify_app "$tmp/$arch/Hasht.app" "$expected_arch"
done

node "$(dirname "$0")/verify-macos-update.cjs" release "$BUILD_VERSION"
