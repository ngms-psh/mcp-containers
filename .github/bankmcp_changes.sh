#!/usr/bin/env bash
# Makes an issue when BankMCP has new code since the version that enable-banking/bankmcp comes from.
# Documentation, tests and its own packages don't count. The same change gives one issue only, also
# after it is closed, and an issue that is still open is updated instead of making another.
# Usage: bankmcp_changes.sh, with GH_REPO and GH_TOKEN. For its test: UPSTREAM is where BankMCP is.
set -euo pipefail
cd "$(dirname "$0")/.."
upstream="${UPSTREAM:-https://github.com/noskillish/bankmcp}"
title_start="BankMCP has new code"
most=50 # commits in the issue

version="$(jq -er .devDependencies.bankmcp enable-banking/package.json)"
base="$(npm view "bankmcp@$version" gitHead)"
[[ "$base" =~ ^[0-9a-f]{40}$ ]] || { echo "BankMCP $version does not say which commit it is" >&2; exit 1; }

copy="$(mktemp -d)"
trap 'rm -rf "$copy"' EXIT
git clone --quiet --bare --filter=blob:none "$upstream" "$copy"
# Only main itself, so a pull request with old commits is also new when it is merged.
newest=""
for commit in $(git -C "$copy" rev-list --first-parent "$base..HEAD" -- src bin); do
  # A new version number is not new code.
  change="$(git -C "$copy" diff -I 'VERSION = "' "$commit^1" "$commit" -- src bin)"
  if [ -n "$change" ]; then newest="${commit:0:12}"; break; fi
done
if [ -z "$newest" ]; then echo "No new code since $version"; exit; fi

# Others wrote the first line of each commit. In a code block it can't make links or call anyone.
commits="$(git -C "$copy" log --format='%h %cs %<(100,trunc)%s' "$base..HEAD" -- src bin | tr -d '`' | sed 's/ *$//')"
count="$(wc -l <<<"$commits")"
if [ "$count" -gt "$most" ]; then
  commits="$(sed "${most}q" <<<"$commits")"$'\n'"and $((count - most)) older ones"
fi
title="$title_start ($newest)"
body="$(cat <<TEXT
\`enable-banking/bankmcp\` is built on BankMCP $version. Since then its code has changed:

\`\`\`text
$commits
\`\`\`

[See every change]($upstream/compare/$base...$newest)

Read it, and take over what we need. See [enable-banking](https://github.com/$GH_REPO/tree/main/enable-banking#bankmcp).
TEXT
)"

# Only our own issues count, for everyone can make one here with the same title.
ours="$(gh api --paginate "repos/$GH_REPO/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100" \
  --jq ".[] | select(.title | startswith(\"$title_start\")) | [.number, .state, .title] | @tsv")"
titles="$(cut -f 3 <<<"$ours")"
if grep -qxF "$title" <<<"$titles"; then echo "There is an issue already"; exit; fi
open="$(awk -F '\t' '$2 == "open" { print $1; exit }' <<<"$ours")"
if [ -n "$open" ]; then
  gh api -X PATCH "repos/$GH_REPO/issues/$open" -f title="$title" -f body="$body" --jq .html_url
else
  gh api "repos/$GH_REPO/issues" -f title="$title" -f body="$body" --jq .html_url
fi
