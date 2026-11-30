#!/usr/bin/env bash
set -euo pipefail
: "${HUNT_STATE_REPO:?Configure HUNT_STATE_REPO (private companion repository)}"
: "${GH_TOKEN:?Configure HUNT_STATE_TOKEN with private repo contents access}"
[[ "$HUNT_STATE_REPO" != "$GITHUB_REPOSITORY" ]] || { echo "::error::State repo must be separate"; exit 1; }
[[ "$(gh api "repos/$HUNT_STATE_REPO" --jq .private)" == true ]] || { echo "::error::Refusing non-private state repository"; exit 1; }
dir="$RUNNER_TEMP/hunt-private-state"
db="state/jobscraper.db"
case "$1" in
  restore)
    git -c credential.helper= -c 'credential.helper=!gh auth git-credential' clone --depth 1 "https://github.com/$HUNT_STATE_REPO.git" "$dir"
    mkdir -p state
    if [[ -f "$dir/jobscraper.db.gz" ]]; then
      gzip -dc "$dir/jobscraper.db.gz" > "$db.tmp"
      mv "$db.tmp" "$db"
      npx tsx scripts/hunt-state.ts hydrate
    elif [[ "${HUNT_STATE_BOOTSTRAP:-0}" == 1 ]]; then
      echo "::notice::Explicitly bootstrapping private state from restored cache and public catalogue"
      npx tsx scripts/hunt-state.ts snapshot
    else
      echo "::error::Private state missing; set HUNT_STATE_BOOTSTRAP=1 only for intentional first migration"
      exit 1
    fi
    ;;
  checkpoint)
    npx tsx scripts/hunt-state.ts snapshot
    gzip -c "$db" > "$dir/jobscraper.db.gz"
    git -C "$dir" add jobscraper.db.gz
    if ! git -C "$dir" diff --cached --quiet; then
      git -C "$dir" -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' commit -m "Hunt checkpoint $GITHUB_RUN_ID"
      git -C "$dir" -c credential.helper= -c 'credential.helper=!gh auth git-credential' push
    fi
    ;;
  *) exit 2 ;;
esac
