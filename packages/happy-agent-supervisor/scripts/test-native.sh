#!/usr/bin/env bash
# The native-only jobs do not install the JS workspace or the TypeScript test runner.
set -euo pipefail
repo="$(cd "$(dirname "$0")/../../.." && pwd)"
mkdir -p "$repo/.local"
scratch="$(mktemp -d "$repo/.local/native.XXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
export TMPDIR="$scratch" TEMP="$scratch" TMP="$scratch"
cargo test --locked "$@"
