#!/usr/bin/env bash
# Builds Fes with Bun inside it for every system, into dist/. Bun can do all of them on one machine.
set -euo pipefail
cd "$(dirname "$0")/.."

# The interface has a native library per system, and bun install only brings the one of this machine.
bun install --frozen-lockfile --production --os='*' --cpu='*'
rm -rf dist

# Not for Macs with Intel: Bun leaves a broken signature in that file, and macOS stops such a program.
for system in darwin-arm64 linux-x64 linux-arm64 windows-x64; do
  name="fes-${system/darwin/macos}"
  program=$([[ $system == windows-* ]] && echo fes.exe || echo fes)
  # The musl library is not among the packages; it is only for systems like Alpine, which these files do not support.
  bun build --compile --minify --target="bun-$system" --external '@opentui/core-linux-*-musl' src/main.ts --outfile "dist/$name/$program"
  if [[ $system == windows-* ]]; then
    (cd "dist/$name" && zip -q "../$name.zip" "$program")
  else
    # Unlike a zip, this keeps the file executable.
    tar -czf "dist/$name.tar.gz" -C "dist/$name" "$program"
  fi
  rm -r "dist/$name"
done
