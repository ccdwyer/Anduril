#!/bin/sh
# Builds the B1-4 CPU helper for the pilot Mac and prints its path and sha256.
# Usage: build.sh <output-path>. Set T3CODE_FACTORY_CPU_HELPER to that path when starting the server.
set -eu
out="${1:?usage: build.sh <output-path>}"
[ "$(uname -s)" = Darwin ] || { echo "factory-cpu-helper: macOS only" >&2; exit 1; }
mkdir -p "$(dirname "$out")"
/usr/bin/cc -O2 -Wall -Wextra -Werror -o "$out" "$(dirname "$0")/main.c"
shasum -a 256 "$out"
