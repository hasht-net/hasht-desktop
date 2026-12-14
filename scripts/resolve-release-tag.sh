#!/usr/bin/env bash
set -euo pipefail

tag=${1:-}
expected_commit=${2:-}
main=refs/remotes/origin/main

if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
  echo 'Expected a release tag such as v0.1.15 or v0.1.15-beta.4.' >&2
  exit 1
fi

commit=$(git rev-parse --verify "refs/tags/$tag^{commit}")
if [[ -n "$expected_commit" && "$commit" != "$expected_commit" ]]; then
  echo 'Release tag no longer points to the event commit.' >&2
  exit 1
fi
if ! git merge-base --is-ancestor "$commit" "$main"; then
  echo 'Release tag must point to a commit reachable from origin/main.' >&2
  exit 1
fi

printf '%s\n' "$commit"
