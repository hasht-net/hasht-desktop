#!/usr/bin/env bash
set -euo pipefail

app=${1:?Expected the packaged macOS app path}
restricted=$(find "$app" \( -type f ! -perm -004 \) -o \( -type d ! -perm -005 \))
if [[ -n "$restricted" ]]; then
  printf 'TestFlight app contains files or directories inaccessible to non-root users:\n%s\n' "$restricted" >&2
  exit 1
fi
