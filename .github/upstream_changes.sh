#!/usr/bin/env bash
# Makes an issue when a project that we have code from has new code since the version we took it from.
# Documentation, tests and its own packages don't count. The same change gives one issue only, also
# after it is closed, and an issue that is still open is updated instead of making another.
# Usage: upstream_changes.sh <enable-banking | digital-post>, with GH_REPO and GH_TOKEN. For its test:
# UPSTREAM is where the project is.
set -euo pipefail
cd "$(dirname "$0")/.."
folder="${1:?folder is missing}"
case "$folder" in
  enable-banking)
    project=BankMCP part=bankmcp address=https://github.com/noskillish/bankmcp
    code=(src bin)
    version="$(jq -er .devDependencies.bankmcp enable-banking/package.json)"
    base="$(npm view "bankmcp@$version" gitHead)"
    ;;
  digital-post)
    project=digitalpost-mcp part=digitalpost-mcp address=https://github.com/kjaerhusm/digitalpost-mcp
    # Not packages/mitid, for we have our own login with MitID.
    code=(packages/digitalpost/src packages/mcp-server/src ':!*.test.ts')
    # It has no versions, so package.json has the address of a commit.
    base="$(jq -er '.devDependencies["digitalpost-mcp"] | split("/") | last' digital-post/package.json)"
    version="${base:0:7}"
    ;;
  *) echo "Not a project we know: $folder" >&2; exit 1 ;;
esac
[[ "$base" =~ ^[0-9a-f]{40}$ ]] || { echo "$project $version does not say which commit it is" >&2; exit 1; }
upstream="${UPSTREAM:-$address}"
title_start="$project has new code"
most=50 # commits in the issue

copy="$(mktemp -d)"
trap 'rm -rf "$copy"' EXIT
git clone --quiet --bare --filter=blob:none "$upstream" "$copy"
# Only main itself, so a pull request with old commits is also new when it is merged.
newest=""
for commit in $(git -C "$copy" rev-list --first-parent "$base..HEAD" -- "${code[@]}"); do
  # A new version number is not new code.
  change="$(git -C "$copy" diff -I "VERSION = [\"']" "$commit^1" "$commit" -- "${code[@]}")"
  if [ -n "$change" ]; then newest="${commit:0:12}"; break; fi
done
if [ -z "$newest" ]; then echo "No new code since $version"; exit; fi

# Others wrote the first line of each commit. In a code block it can't make links or call anyone.
commits="$(git -C "$copy" log --format='%h %cs %<(100,trunc)%s' "$base..HEAD" -- "${code[@]}" | tr -d '`' | sed 's/ *$//')"
count="$(wc -l <<<"$commits")"
if [ "$count" -gt "$most" ]; then
  commits="$(sed "${most}q" <<<"$commits")"$'\n'"and $((count - most)) older ones"
fi
title="$title_start ($newest)"
body="$(cat <<TEXT
\`$folder/$part\` is built on $project $version. Since then its code has changed:

\`\`\`text
$commits
\`\`\`

[See every change]($upstream/compare/$base...$newest)

Read it, and take over what we need. See [$folder](https://github.com/$GH_REPO/tree/main/$folder#$part).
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
