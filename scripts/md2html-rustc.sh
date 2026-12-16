#!/bin/sh
# Cargo runs this in place of rustc while scripts/build-md2html.mjs builds the Markdown module; $1 is the real rustc.
# It passes everything through except `rustc -vV`, where it reports one fixed `host:` line. Cargo hashes that output
# into the crate metadata of pulldown-cmark (through its build script, which runs on the build machine), and the
# metadata moves code in the module, so without this every kind of machine would build different bytes. The build
# script does nothing with the host, and cargo still compiles it for the real machine.
rustc="$1"
shift
if [ "$1" = "-vV" ] && [ "$#" -eq 1 ]; then
  out=$("$rustc" -vV) || exit $?
  printf '%s\n' "$out" | sed 's/^host: .*/host: x86_64-unknown-linux-gnu/'
  exit 0
fi
exec "$rustc" "$@"
