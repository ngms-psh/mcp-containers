#!/usr/bin/env bash
# Builds, tests and publishes the images, each on its own, so a change only touches the images it is in.
#   .github/images.sh test                   our own changes: the tests of the images that are not as on
#                                            main, without Docker. What has passed is not run again
#   .github/images.sh changed <git ref>      the images whose files are not as they were there
#   .github/images.sh unpublished            the images that the tag main is not built from
#   .github/images.sh build <image>...
#   .github/images.sh test-built <image>...  for updates from Dependabot: builds them and tests inside them
#   .github/images.sh together               the browser behind the tunnel, with both images
#   .github/images.sh starts <image>...      they start, and nobody gets in without a token
#   .github/images.sh publish <image>...     needs a login to the registry
set -euo pipefail
cd "$(dirname "$0")/.."
all=(tunnel browser groceries mitid enable-banking digital-post)
registry="ghcr.io/${GITHUB_REPOSITORY:-ngms-psh/mcp-containers}"

# What an image is built from, besides its own folder.
shared() {
  case "$1" in
    mitid) echo browser ;;
    enable-banking | digital-post) echo browser/access.mjs ;;
  esac
}

# The files of an image at a git ref, as a checksum. Without tests and texts, which are not in the image.
source_of() {
  git ls-tree -r "$2" -- "$1" $(shared "$1") \
    | grep -vE '(\.md|\.test\.mjs|_test\.go|/test_[^/]*\.py|/fake[^/]*\.mjs)$' | sha256sum | cut -c 1-40
}

# Also the tests. Those of the tunnel use the browser.
tested_with() {
  local more
  more="$(shared "$1")"
  if [ "$1" = tunnel ]; then more=browser; fi
  git ls-tree -r "$2" -- "$1" $more | grep -v '\.md$' | sha256sum
}

digest() { docker buildx imagetools inspect "$1" --format '{{.Manifest.Digest}}' 2> /dev/null || true; }

# The image of the browser is what the others are built on. Published already, it is only fetched.
need_browser() {
  local published
  if docker image inspect browser > /dev/null 2>&1; then return; fi
  published="$registry/browser:source-$(source_of browser HEAD)"
  if [ -n "$(digest "$published")" ]; then
    docker pull --quiet "$published" && docker tag "$published" browser
  else
    docker build -q -t browser browser
  fi
}

build() {
  local image
  for image in "$@"; do
    if [ -n "$(shared "$image")" ]; then need_browser; fi
    docker build -q -t "$image" "$image"
  done
}

started=()
stop() { [ "${#started[@]}" = 0 ] || docker rm -f "${started[@]}" > /dev/null; }
trap stop EXIT

run() { started+=("$(docker run -d "$@")"); }

# <port> <path that needs a token>
closed() {
  curl --retry 10 --retry-all-errors --retry-delay 1 -fsS "http://localhost:$1/health"
  test "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$1$2")" = 401
}

starts() {
  local id=(-e TENANT_ID=x -e CLIENT_ID=x) image
  for image in "$@"; do
    case "$image" in
      tunnel) docker create tunnel > /dev/null ;; # it needs a home network, so only its tests start it
      groceries)
        run -p 8080:8080 "${id[@]}" -e CALLER=x groceries
        closed 8080 /mcp
        ;;
      browser)
        run -p 8082:8080 "${id[@]}" -e CALLERS='{"x": ["browse"]}' browser /app/front/front.mjs
        closed 8082 /mcp
        docker run --rm -e IDENTITY_HEADER=x browser -e 'process.exit(process.env.IDENTITY_HEADER ? 1 : 0)'
        run browser # both programs in it answer
        docker exec "${started[-1]}" node -e '
          const up = async (url) => { for (;;) try { return (await fetch(url)).status; } catch { await new Promise((again) => setTimeout(again, 500)); } };
          (async () => { await up("http://127.0.0.1:8931/mcp"); process.exit((await up("http://127.0.0.1:8932/x")) === 404 ? 0 : 1); })()'
        ;;
      mitid)
        run -p 8081:8080 "${id[@]}" -e CALLERS='{"x": ["login"]}' mitid
        closed 8081 /login
        ;;
      enable-banking)
        run -p 8083:8080 "${id[@]}" -e CALLERS='{"x": ["list_accounts"]}' \
          -e VAULT_URL=https://x.example -e REDIRECT_URL=https://x.example -e PSU_IP=192.0.2.7 enable-banking
        closed 8083 /list_accounts
        ;;
      digital-post)
        run -p 8084:8080 "${id[@]}" -e CALLERS='{"x": ["list_folders"]}' \
          -e VAULT_URL=https://x.example -e DIGITAL_POST_CLIENT_SECRET=x -e E_BOKS_CLIENT_SECRET=x digital-post
        closed 8084 /list_folders
        ;;
      *) echo "Unknown image: $image" >&2; return 1 ;;
    esac
  done
}

# The files as they are now, also those that are not committed.
now() {
  local index
  index="$(mktemp)"
  cp "$(git rev-parse --git-path index)" "$index"
  GIT_INDEX_FILE="$index" git add -A
  GIT_INDEX_FILE="$index" git write-tree
  rm -f "$index"
}

# As in the image, where mitid is next to the front of the browser.
node_tests() {
  local work app
  work="$(mktemp -d)"
  cp -r browser "$work/front"
  cp -r "$1" "$work/app"
  case "$1" in
    browser) app=front ;;
    *) app=app ;;
  esac
  if [ "$1" = mitid ]; then
    cp browser/{access,gate,site}.mjs browser/package*.json "$work/app/"
  elif [ "$1" != browser ]; then
    cp browser/access.mjs "$work/app/"
  fi
  (
    cd "$work/$app"
    npm ci --ignore-scripts --silent
    if [ "$1" = mitid ]; then
      rm -rf /dev/shm/login-* # from a run that was stopped. A test looks for what is left there
      ln -sfn "$PWD/node_modules" ../front/node_modules
      ln -s "$(dirname "$(realpath "$(npm root -g)/playwright")")/playwright-core" node_modules/playwright-core
    fi
    mkdir "$work/tmp"
    TMPDIR="$work/tmp" node --test
  )
  rm -rf "$work"
}

test_one() {
  case "$1" in
    tunnel) cd tunnel && test -z "$(gofmt -l .)" && go vet . && go test . ;;
    groceries) cd groceries && UV_PROJECT_ENVIRONMENT="${TMPDIR:-/tmp}/groceries-venv" uv run --frozen pytest -q -p no:cacheprovider ;;
    *) node_tests "$1" ;;
  esac
}

test_here() {
  local base image key one tree passed logs failed=0
  local -A running=()
  tree="$(now)"
  passed="$(git rev-parse --git-path tests-passed)"
  logs="$(mktemp -d)"
  git fetch --quiet origin main
  base="$(git merge-base HEAD FETCH_HEAD)"
  for one in small_update upstream_changes images; do ".github/${one}_test.sh" > /dev/null; done
  for image in $(changed "$base" "$tree"); do
    # Here the tunnel is tested without the browser.
    if [ "$image" = tunnel ] && git diff --quiet "$base" "$tree" -- tunnel; then continue; fi
    key="$image $(tested_with "$image" "$tree")"
    if grep -qsxF "$key" "$passed"; then
      echo "$image: these files have passed already"
      continue
    fi
    (set -e; test_one "$image") > "$logs/$image" 2>&1 &
    running["$image"]=$!
  done
  for image in "${!running[@]}"; do
    if wait "${running[$image]}"; then
      echo "$image $(tested_with "$image" "$tree")" >> "$passed"
      echo "$image: passed"
    else
      failed=1
      cat "$logs/$image"
      echo "$image: FAILED"
    fi
  done
  rm -rf "$logs"
  return "$failed"
}

changed() { # <git ref> <git ref>
  local image
  for image in "${all[@]}"; do
    if [ "$(tested_with "$image" "$1")" != "$(tested_with "$image" "$2")" ]; then echo "$image"; fi
  done
}

together() {
  docker image inspect tunnel > /dev/null 2>&1 || docker build -q -t tunnel tunnel
  need_browser
  (cd tunnel && go vet -tags browser . && go test -tags browser -run Browser .)
}

tests_inside() {
  local image uv
  for image in "$@"; do
    case "$image" in
      tunnel)
        need_browser
        (cd tunnel && test -z "$(gofmt -l .)" && go vet -tags browser . && go test -race -tags browser .)
        ;;
      groceries)
        uv="$(sed -n 's/^FROM \(ghcr.*\) AS build/\1/p' groceries/Dockerfile)"
        docker run --rm -v "$PWD/groceries:/app:ro" -w /app -e UV_PROJECT_ENVIRONMENT=/tmp/venv \
          "$uv" uv run --frozen pytest -q -p no:cacheprovider
        ;;
      browser)
        docker run --rm -u root -v "$PWD/browser:/tests:ro" --entrypoint sh browser \
          -c 'cd /app/front && cp /tests/*.mjs . && node --test'
        ;;
      mitid)
        docker run --rm -u root -v "$PWD/mitid:/tests:ro" --entrypoint sh mitid -c 'cp /tests/*.mjs . && node --test'
        ;;
      *)
        docker run --rm -u root -v "$PWD/$image:/tests:ro" "$image" \
          sh -c 'cp -r /tests /tmp/t && cd /tmp/t && npm ci --ignore-scripts && node --test'
        ;;
    esac
  done
}

# Right after a push, the registry sometimes says that it does not know what it just got.
push() {
  local wait
  for wait in 5 15 30; do
    if docker push --quiet "$1"; then return; fi
    sleep "$wait"
  done
  docker push --quiet "$1"
}

publish() {
  local image name source
  for image in "$@"; do
    name="$registry/$image"
    source="source-$(source_of "$image" HEAD)"
    docker tag "$image" "$name:$source"
    push "$name:$source"
    docker tag "$image" "$name:main"
    push "$name:main" # last, so it is always an image that is complete
    docker inspect --format '{{index .RepoDigests 0}}' "$name:$source"
  done
}

action="${1:-}"
shift || true
case "$action" in
  changed) changed "${1:?git ref is missing}" HEAD ;;
  unpublished)
    for image in "${all[@]}"; do
      published="$(digest "$registry/$image:source-$(source_of "$image" HEAD)")"
      if [ -z "$published" ] || [ "$published" != "$(digest "$registry/$image:main")" ]; then echo "$image"; fi
    done
    ;;
  build | starts | publish) "$action" "$@" ;;
  test) test_here ;;
  together) together ;;
  test-built)
    build "$@"
    tests_inside "$@"
    starts "$@"
    ;;
  *) echo "Usage: $0 test|changed|unpublished|build|test-built|together|starts|publish ..." >&2; exit 1 ;;
esac
