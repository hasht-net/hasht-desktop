#!/usr/bin/env bash
set -euo pipefail

for name in CSC_LINK CSC_KEY_PASSWORD ASC_API_KEY_P8 ASC_KEY_ID ASC_ISSUER_ID; do
  if [[ -z "${!name:-}" ]]; then
    echo "Missing macOS signing configuration: $name" >&2
    exit 1
  fi
done

key_dir=$(mktemp -d "${RUNNER_TEMP:?}/hasht-notary.XXXXXX")
trap 'rm -rf "$key_dir"' EXIT
export APPLE_API_KEY="$key_dir/AuthKey.p8"
export APPLE_API_KEY_ID="$ASC_KEY_ID"
export APPLE_API_ISSUER="$ASC_ISSUER_ID"
(umask 077; printf '%s' "$ASC_API_KEY_P8" > "$APPLE_API_KEY")
unset ASC_API_KEY_P8 CSC_INSTALLER_LINK CSC_INSTALLER_KEY_PASSWORD

npx --no-install electron-builder --mac --publish never \
  --config.forceCodeSigning=true --config.mac.notarize=true \
  --config.mac.artifactName='${productName}-${version}-${arch}.${ext}' \
  --config.mac.bundleShortVersion="${BUILD_VERSION%%-*}" \
  --config.buildVersion="$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT" "$@"
