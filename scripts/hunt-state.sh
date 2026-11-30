#!/usr/bin/env bash
set -euo pipefail
: "${HUNT_STATE_REPO:?Configure HUNT_STATE_REPO (private companion repository)}"
: "${GH_TOKEN:?Configure HUNT_STATE_TOKEN with private repo contents access}"
[[ "$HUNT_STATE_REPO" != "$GITHUB_REPOSITORY" ]] || { echo "::error::State repo must be separate"; exit 1; }
[[ "$(gh api "repos/$HUNT_STATE_REPO" --jq .private)" == true ]] || { echo "::error::Refusing non-private state repository"; exit 1; }
# Smoke runs can ONLY write the separate smoke ref, never the production ref.
if [[ "${DRY_RUN_EMAIL:-0}" == 1 ]]; then
  lane=state-smoke-latest
  marker=state-smoke-initialized
else
  [[ "${GITHUB_REF:-}" == refs/heads/main ]] || { echo "::error::Production state requires main"; exit 1; }
  lane=state-latest
  marker=state-initialized
fi
remote="https://github.com/$HUNT_STATE_REPO.git"
dir="$RUNNER_TEMP/hunt-private-state"
db="state/jobscraper.db"
git_auth() { git -c http.https://github.com/.extraheader= -c credential.helper= -c 'credential.helper=!gh auth git-credential' "$@"; }
ref="refs/heads/$lane"
marker_ref="refs/heads/$marker"
case "$1" in
  restore)
    mkdir -p state "$dir"
    # A failed lookup (authentication, network, HTTP 5xx) is fatal under set -e.
    # An empty successful lookup is the only evidence a ref does not exist.
    refs=$(git_auth -C "$dir" ls-remote "$remote" "$ref" "$marker_ref")
    head=$(printf '%s\n' "$refs" | awk -v ref="$ref" '$2==ref {print $1}')
    initialized=$(printf '%s\n' "$refs" | awk -v ref="$marker_ref" '$2==ref {print $1}')
    printf '%s' "$head" > "$dir/expected-head"
    if [[ -n "$head" ]]; then
      [[ -n "$initialized" ]] || { echo "::error::State ref exists without initialization marker"; exit 1; }
      git_auth -C "$dir" clone --depth 1 --single-branch --branch "$lane" "$remote" checkout
      [[ "$(git -C "$dir/checkout" rev-parse HEAD)" == "$head" ]] || { echo "::error::State changed during restore"; exit 1; }
      [[ -s "$dir/checkout/jobscraper.db.gz" ]] || { echo "::error::Existing state ref has no snapshot"; exit 1; }
      gzip -t "$dir/checkout/jobscraper.db.gz"
      gzip -dc "$dir/checkout/jobscraper.db.gz" > "$db.tmp"
      mv "$db.tmp" "$db"
      npx tsx scripts/hunt-state.ts verify
      npx tsx scripts/hunt-state.ts hydrate
    elif [[ -z "$initialized" && "${HUNT_STATE_BOOTSTRAP:-0}" == 1 ]]; then
      [[ ! -e "$db" ]] || { echo '::error::Refusing bootstrap over an existing local DB'; exit 1; }
      echo "::notice::First initialization of $lane; production alerts suppressed for this cycle"
      npx tsx scripts/hunt-state.ts snapshot
      printf '%s\n' 'HUNT_BOOTSTRAP_RUN=1' >> "$GITHUB_ENV"
    else
      echo "::error::State ref missing or previously initialized; refusing bootstrap"
      exit 1
    fi
    ;;
  checkpoint)
    [[ -f "$dir/expected-head" ]] || { echo "::error::No verified restore lease"; exit 1; }
    expected=$(cat "$dir/expected-head")
    npx tsx scripts/hunt-state.ts snapshot
    npx tsx scripts/hunt-state.ts verify
    tmp=$(mktemp -d "$RUNNER_TEMP/hunt-checkpoint.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    gzip -n -c "$db" > "$tmp/jobscraper.db.gz"
    gzip -t "$tmp/jobscraper.db.gz"
    git -C "$tmp" init -q
    git -C "$tmp" add jobscraper.db.gz
    # Every snapshot is a root commit. Lease prevents concurrent writers from
    # silently overwriting a newer state. Initialization marker is permanent.
    git -C "$tmp" -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' commit -qm "Hunt checkpoint $GITHUB_RUN_ID"
    if [[ -z "$expected" ]]; then
      git_auth -C "$tmp" push --atomic --force-with-lease="$ref:" --force-with-lease="$marker_ref:" "$remote" "HEAD:$ref" "HEAD:$marker_ref"
    else
      git_auth -C "$tmp" push --force-with-lease="$ref:$expected" "$remote" "HEAD:$ref"
    fi
    git -C "$tmp" rev-parse HEAD | tr -d '\n' > "$dir/expected-head"
    echo "::notice::Verified SQLite root snapshot published to $lane ($(du -h "$tmp/jobscraper.db.gz" | cut -f1))"
    ;;
  *) exit 2 ;;
esac
