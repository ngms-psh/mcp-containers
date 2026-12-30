#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
expect() {
  local got
  got="$(./small_update.sh "$2" "$3")"
  [ "$got" = "$1" ] || { echo "$3: expected $1, got $got" >&2; exit 1; }
}
expect yes dependabot/docker/browser/playwright/mcp-v0.0.89 'build(deps): bump playwright/mcp from v0.0.88 to v0.0.89 in /browser'
expect no dependabot/docker/browser/playwright/mcp-v0.1.0 'build(deps): bump playwright/mcp from v0.0.88 to v0.1.0 in /browser'
expect yes dependabot/docker/groceries/python-1234567 'build(deps): bump python from `8ecf205` to `1234567` in /groceries'
expect no dependabot/docker/groceries/python-3.15-slim-trixie 'build(deps): bump python from 3.13-slim-trixie to 3.15-slim-trixie in /groceries'
expect no dependabot/docker/groceries/python-3.13-alpine 'build(deps): bump python from 3.13-slim-trixie to 3.13-alpine in /groceries'
expect no dependabot/docker/groceries/astral-sh/uv-0.14-python3.13-trixie-slim 'build(deps): bump astral-sh/uv from 0.9-python3.13-trixie-slim to 0.14-python3.13-trixie-slim in /groceries'
expect yes dependabot/docker/tunnel/golang-1.27.6 'build(deps): bump golang from 1.27.5 to 1.27.6 in /tunnel'
expect no dependabot/docker/tunnel/golang-1.28.0 'build(deps): bump golang from 1.27.5 to 1.28.0 in /tunnel'
expect yes dependabot/go_modules/tunnel/tunnel-abc 'build(deps): bump the tunnel group in /tunnel with 2 updates'
expect yes dependabot/uv/groceries/mcp-1.30.0 'build(deps): bump mcp from 1.29.1 to 1.30.0 in /groceries'
expect no dependabot/uv/groceries/mcp-2.0.0 'build(deps): bump mcp from 1.29.1 to 2.0.0 in /groceries'
expect no dependabot/uv/groceries/x-0.3.0 'build(deps): bump x from 0.2.1 to 0.3.0 in /groceries'
expect no dependabot/uv/groceries/handle-mcp-1.19.1 'build(deps): bump handle-mcp from 1.19.0 to 1.19.1 in /groceries'
expect yes dependabot/npm_and_yarn/browser/jose-6.3.2 'build(deps): bump jose from 6.3.1 to 6.3.2 in /browser'
expect no dependabot/npm_and_yarn/browser/jose-6.4.0 'build(deps): bump jose from 6.3.1 to 6.4.0 in /browser'
expect no dependabot/npm_and_yarn/browser/jose-7.0.0 'build(deps): bump jose from 6.3.1 to 7.0.0 in /browser'
expect no dependabot/github_actions/actions/checkout-8 'build(deps): bump actions/checkout from 7 to 8'
expect no someone/else 'build(deps): bump golang from 1.27.5 to 1.27.6 in /tunnel'
echo ok
