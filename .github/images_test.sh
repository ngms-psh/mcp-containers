#!/usr/bin/env bash
# Which images a change is in. In a copy, so nothing here is touched.
set -euo pipefail
repo="$(mktemp -d)"
trap 'rm -rf "$repo"' EXIT
cd "$(dirname "$0")/.."
git ls-files -z --cached --others --exclude-standard | xargs -0 cp --parents -t "$repo"
cd "$repo" && git init -q
git config user.name test && git config user.email test@example.com
git config commit.gpgsign false && git add -A && git commit -qm start
expect() { # <file> <images>
  echo "#" >> "$1" && git add -A && git commit -qm "$1"
  got="$(.github/images.sh changed HEAD~1 | paste -sd ' ')"
  [ "$got" = "$2" ] || { echo "$1: expected '$2', got '$got'" >&2; exit 1; }
}
expect mitid/login.mjs "mitid"
expect mitid/login.test.mjs "mitid"
expect groceries/uv.lock "groceries"
expect tunnel/main.go "tunnel"
expect enable-banking/server.mjs "enable-banking"
expect browser/front.mjs "tunnel browser mitid"
expect browser/access.mjs "tunnel browser mitid enable-banking digital-post"
expect mitid/README.md ""
expect README.md ""
echo ok
