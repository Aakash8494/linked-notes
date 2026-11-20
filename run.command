#!/bin/sh
# Double-click this on macOS to start linked-notes in its own window.
cd "$(dirname "$0")" || exit 1
if ! command -v go >/dev/null 2>&1; then
  echo "Go is not installed. Get it from https://go.dev/dl/ (version 1.21 or newer),"
  echo "or download a ready-made program from the repo's Releases page."
  echo; echo "Press Return to close."; read -r _; exit 1
fi
exec go run . -app "$@"
