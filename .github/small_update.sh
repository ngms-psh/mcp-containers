#!/usr/bin/env bash
# Says yes when a pull request from Dependabot may be merged as soon as the tests pass, otherwise no.
# Yes: a new build of the same version, a new patch version, a new minor version of a Python package
# from 1.0 and up, and any Go modules, since a new major version of those has another name.
# No: handle-mcp, whose code must be read first (groceries/pyproject.toml), and everything else, such as a new minor version of Python, and what this script does not recognize.
# Usage: small_update.sh <branch> <title>
set -euo pipefail
branch="${1:?branch is missing}"
title="${2:?title is missing}"

if [[ "$branch $title" == *handle-mcp* ]]; then echo no; exit; fi
case "$branch" in
  dependabot/go_modules/*) echo yes; exit ;;
  dependabot/docker/* | dependabot/uv/* | dependabot/npm_and_yarn/*) ;;
  *) echo no; exit ;;
esac
if ! [[ "$title" =~ \ from\ ([^ ]+)\ to\ ([^ ]+)(\ in\ [^ ]+)?$ ]]; then echo no; exit; fi
from="${BASH_REMATCH[1]//\`/}"
to="${BASH_REMATCH[2]//\`/}"
digest='^[0-9a-f]{7,64}$'
version='^v?([0-9]+)\.([0-9]+)(\.[0-9]+)?(-.+)?$'
if [[ "$from" =~ $digest && "$to" =~ $digest ]]; then echo yes; exit; fi
if ! [[ "$from" =~ $version ]]; then echo no; exit; fi
major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" suffix="${BASH_REMATCH[4]}"
if ! [[ "$to" =~ $version ]] || [ "${BASH_REMATCH[1]}" != "$major" ] || [ "${BASH_REMATCH[4]}" != "$suffix" ]; then
  echo no
elif [ "${BASH_REMATCH[2]}" = "$minor" ] || [[ "$branch" == dependabot/uv/* && "$major" != 0 ]]; then
  echo yes
else
  echo no
fi
