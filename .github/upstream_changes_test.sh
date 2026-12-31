#!/usr/bin/env bash
# A made-up BankMCP, digitalpost-mcp, npm and GitHub.
set -euo pipefail
cd "$(dirname "$0")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export GH_REPO=x/y UPSTREAM="$work/upstream" SENT="$work/sent" ISSUES="$work/issues" PATH="$work/bin:$PATH"
mkdir -p "$work/bin" "$UPSTREAM/src"
touch "$ISSUES"

git() { command git -c user.name=x -c user.email=x@example.com -c commit.gpgsign=false -c init.defaultBranch=main "$@"; }
commit() { # file, text
  echo "$2" >>"$UPSTREAM/$1"
  git -C "$UPSTREAM" add -A
  git -C "$UPSTREAM" commit --quiet -m "$2"
}
git init --quiet "$UPSTREAM"
commit src/data.ts first
commit src/mcp.ts 'const VERSION = "1";'
printf '#!/bin/sh\necho %s\n' "$(git -C "$UPSTREAM" rev-parse HEAD)" >"$work/bin/npm"
cat >"$work/bin/gh" <<'GH'
#!/bin/sh
case "$*" in *state=all*) cat "$ISSUES" ;; *) printf '%s\n' "$*" >"$SENT" ;; esac
GH
chmod +x "$work/bin/npm" "$work/bin/gh"

run() {
  rm -f "$SENT"
  UPSTREAM="file://$UPSTREAM" ./upstream_changes.sh "${1:-enable-banking}" >/dev/null # as from GitHub
}
newest() { git -C "$UPSTREAM" rev-parse --short=12 HEAD; }
sent() { grep -qF -- "$1" "$SENT" || { echo "Missing: $1" >&2; cat "$SENT" >&2; exit 1; }; }
nothing() { [ ! -e "$SENT" ] || { echo "$1" >&2; cat "$SENT" >&2; exit 1; }; }

run; nothing "An issue without a change"
commit README.md "docs: more words"
commit package.json "release"
commit src/mcp.ts 'const VERSION = "2";'
run; nothing "An issue about documentation"

commit src/data.ts 'fix: thanks @someone, see `#1`'
run
short="$(newest)"
sent "api repos/x/y/issues -f title=BankMCP has new code ($short)"
sent "is built on BankMCP $(jq -r .devDependencies.bankmcp ../enable-banking/package.json)."
sent "fix: thanks @someone, see #1"
if grep -qF "more words" "$SENT"; then echo "Documentation is in the issue" >&2; exit 1; fi

printf '7\tclosed\tBankMCP has new code (%s)\n' "$short" >"$ISSUES"
run; nothing "The same change gave two issues"
commit src/data.ts "feat: more"
run; sent "api repos/x/y/issues -f"
printf '8\topen\tBankMCP has new code (%s)\n' "$short" >"$ISSUES"
run; sent "-X PATCH repos/x/y/issues/8"

# Its commit is older than the newest on main.
git -C "$UPSTREAM" checkout --quiet -b other HEAD~1
GIT_COMMITTER_DATE="2020-01-01T00:00:00Z" commit src/other.ts "feat: from a pull request"
git -C "$UPSTREAM" checkout --quiet main
printf '8\tclosed\tBankMCP has new code (%s)\n' "$(newest)" >"$ISSUES"
run; nothing "The same change gave two issues"
git -C "$UPSTREAM" merge --quiet --no-edit other >/dev/null
run; sent "api repos/x/y/issues -f title=BankMCP has new code ($(newest))"; sent "feat: from a pull request"

for n in $(seq 60); do commit src/data.ts "fix: $n"; done
run; sent "and 15 older ones" # with the four from before and the merge

printf '#!/bin/sh\n' >"$work/bin/npm"
if ./upstream_changes.sh enable-banking 2>/dev/null; then echo "A version without a commit must fail" >&2; exit 1; fi

# digitalpost-mcp has its commit in package.json, so it gets a copy of the script with another package.json.
rm -rf "$UPSTREAM"; : >"$ISSUES"
mkdir -p "$UPSTREAM"/packages/{digitalpost,mcp-server,mitid}/src "$work"/copy/{.github,digital-post}
git init --quiet "$UPSTREAM"
commit packages/mcp-server/src/version.ts "export const VERSION = '1';"
commit packages/digitalpost/src/api.ts first
base="$(git -C "$UPSTREAM" rev-parse HEAD)"
cp upstream_changes.sh "$work/copy/.github"
echo "{\"devDependencies\": {\"digitalpost-mcp\": \"https://codeload.github.com/x/digitalpost-mcp/tar.gz/$base\"}}" >"$work/copy/digital-post/package.json"
cd "$work/copy/.github"

run digital-post; nothing "An issue without a change"
commit README.md "docs: more words"
commit packages/digitalpost/src/api.test.ts "test: more"
commit packages/mitid/src/index.ts "feat: a login we do not use"
commit packages/mcp-server/src/version.ts "export const VERSION = '2';"
run digital-post; nothing "An issue about something we do not use"
commit packages/digitalpost/src/api.ts "fix: folders"
run digital-post
sent "api repos/x/y/issues -f title=digitalpost-mcp has new code ($(newest))"
sent "is built on digitalpost-mcp ${base:0:7}."
sent "fix: folders"
sent "/compare/$base...$(newest)"
if grep -qE "more words|test: more|do not use" "$SENT"; then echo "Something we do not use is in the issue" >&2; exit 1; fi
if ./upstream_changes.sh other 2>/dev/null; then echo "A folder it does not know must fail" >&2; exit 1; fi
echo ok
