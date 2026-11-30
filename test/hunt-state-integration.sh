#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git init -q --bare "$tmp/remote.git"
mkdir -p "$tmp/bin" "$tmp/work/state" "$tmp/work/data" "$tmp/runner"
ln -s "$root/node_modules" "$tmp/work/node_modules"
mkdir -p "$tmp/work/scripts"
cp "$root/scripts/hunt-state.ts" "$tmp/work/scripts/"
ln -s "$root/src" "$tmp/work/src"
cat > "$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" == api ]]; then
  if [[ "${FAIL_API:-0}" == 1 ]]; then exit 1; fi
  echo true
else
  exit 1
fi
EOF
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH"
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0="url.file://$tmp/remote.git.insteadOf"
export GIT_CONFIG_VALUE_0="https://github.com/owner/private-state.git"
export HUNT_STATE_REPO=owner/private-state GH_TOKEN=mock GITHUB_REPOSITORY=owner/public
export GITHUB_REF=refs/heads/main GITHUB_RUN_ID=local-test HUNT_STATE_BOOTSTRAP=1
export RUNNER_TEMP="$tmp/runner" GITHUB_ENV="$tmp/env"
cd "$tmp/work"
printf '[]\n' > data/jobs.json
printf '{}\n' > state/seen.json
script="$root/scripts/hunt-state.sh"
expect_fail() {
  if "$@"; then echo "Expected command to fail: $*" >&2; exit 1; fi
}
# A failed private-repo API check must not initialize anything.
FAIL_API=1 expect_fail bash "$script" restore
test ! -e state/jobscraper.db
# Initial root checkpoint creates the marker and latest atomically.
bash "$script" restore
bash "$script" checkpoint
git --git-dir="$tmp/remote.git" rev-parse refs/heads/state-initialized > "$tmp/marker"
first=$(git --git-dir="$tmp/remote.git" rev-parse refs/heads/state-latest)
printf '{"job":"2026-11-30T00:00:00Z"}\n' > state/seen.json
bash "$script" checkpoint
second=$(git --git-dir="$tmp/remote.git" rev-parse refs/heads/state-latest)
[[ "$first" != "$second" ]]
[[ "$(git --git-dir="$tmp/remote.git" rev-list --count refs/heads/state-latest)" == 1 ]]
[[ "$(git --git-dir="$tmp/remote.git" rev-parse refs/heads/state-initialized)" == "$(cat "$tmp/marker")" ]]
# Stale writer cannot overwrite the newer remote snapshot.
printf '%s' "$first" > "$RUNNER_TEMP/hunt-private-state/expected-head"
expect_fail bash "$script" checkpoint
[[ "$(git --git-dir="$tmp/remote.git" rev-parse refs/heads/state-latest)" == "$second" ]]
# Fresh restore proves the persisted gzip/SQLite state and hydration.
rm -rf "$RUNNER_TEMP/hunt-private-state" state/jobscraper.db
printf '{}\n' > state/seen.json
bash "$script" restore
grep -q '"job"' state/seen.json
# Smoke writes only to its own root and marker, never the production ref.
rm -rf "$RUNNER_TEMP/hunt-private-state" state/jobscraper.db
export DRY_RUN_EMAIL=1 GITHUB_REF=refs/heads/fix/hunt
bash "$script" restore
bash "$script" checkpoint
[[ "$(git --git-dir="$tmp/remote.git" rev-list --count refs/heads/state-smoke-latest)" == 1 ]]
[[ "$(git --git-dir="$tmp/remote.git" rev-parse refs/heads/state-latest)" == "$second" ]]
# The bootstrap flag cannot resurrect a deleted, previously initialized lane.
git --git-dir="$tmp/remote.git" update-ref -d refs/heads/state-latest
rm -rf "$RUNNER_TEMP/hunt-private-state"
export DRY_RUN_EMAIL=0 GITHUB_REF=refs/heads/main
expect_fail bash "$script" restore
# Explicit transport failure is also fatal, not a missing ref.
export GIT_CONFIG_KEY_0="url.file://$tmp/absent.git.insteadOf"
expect_fail bash "$script" restore
echo 'Private state regression: root history, restore, stale lease, smoke isolation, bootstrap guard PASS'
