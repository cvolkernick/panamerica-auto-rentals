#!/usr/bin/env bash
# Guard for Panamerica Pages deploys. It refuses (exit 1) unless the deploy
# looks safe. It runs in two places:
#   - the "predeploy" hook of "npm run deploy" (no arguments: npm only forwards
#     extra args to the "deploy" script itself), and
#   - scripts/pages-deploy.sh, the "deploy" script, which passes it the
#     forwarded arguments and only then runs wrangler.
#
# Why: on 2026-12-09 deploy 24f6e895 was run from another directory. Wrangler
# finds functions/ relative to the working directory, so the Functions bundle
# was dropped and the portal API returned 404. A good deploy log contains
# "Uploading Functions bundle".
#
# Also on 2026-12-09 (5:58 AM ET) a proof step ran "npm run deploy -- --version"
# in an unbuilt clean checkout. out/ existed but was empty, the old guard only
# checked that out/ existed, and wrangler deployed 0 static files to
# production, so every page returned 404. This guard now also requires
# out/index.html, out/partners/index.html and a minimum number of files in
# out/, refuses proof/test contexts, and refuses help/version arguments.

set -u

# A normal production build has about 330 files in out/.
MIN_OUT_FILES=200

refuse() {
  echo "pages-deploy-check: REFUSING to deploy: $1" >&2
  if [ $# -gt 1 ]; then
    echo "pages-deploy-check: $2" >&2
  fi
  exit 1
}

# 1) Proof / test contexts. A deploy must be a deliberate operator action.
[ -z "${CI:-}" ] || refuse "running in CI (CI is set)" "deploys are not run from CI or test jobs."
[ "${NODE_ENV:-}" != "test" ] || refuse "NODE_ENV=test (test context)" "deploys are not run from tests."
[ -z "${VITEST:-}" ] || refuse "VITEST is set (test context)" "deploys are not run from tests."
[ -z "${JEST_WORKER_ID:-}" ] && [ -z "${JEST:-}" ] || refuse "JEST or JEST_WORKER_ID is set (test context)" "deploys are not run from tests."
[ -z "${PROOF:-}" ] || refuse "PROOF is set (proof script)" "proof steps must not deploy; use 'npx wrangler --version' to check wrangler."
[ -z "${DEPLOY_DRY:-}" ] || refuse "DEPLOY_DRY is set (dry-run/proof)" "proof steps must not deploy; use 'npx wrangler --version' to check wrangler."

# 2) Help / version arguments forwarded by npm (npm appends them to the end of
#    the deploy script, so only scripts/pages-deploy.sh can see them).
for arg in "$@"; do
  case "$arg" in
    --help|-h|--version|-v)
      refuse "argument '$arg' asks for help or a version, not a deploy" \
        "to check the wrangler version run 'npx wrangler --version' instead."
      ;;
  esac
done

# 3) Repo root (functions/ must be found by wrangler).
root_hint="cd to the repo root (where functions/ lives) and retry."
[ -d functions ] || refuse "no functions/ directory in $(pwd)" "$root_hint"
[ -f functions/_middleware.ts ] || refuse "functions/_middleware.ts is missing in $(pwd)" "$root_hint"
[ -f package.json ] || refuse "no package.json in $(pwd)" "$root_hint"

name=$(node -e 'try{process.stdout.write(String(require(process.cwd()+"/package.json").name||""))}catch(e){}' 2>/dev/null)
[ "$name" = "panamerica-auto-rentals" ] || refuse "package.json name is '$name', expected 'panamerica-auto-rentals'" "$root_hint"

# 4) A real, complete static build.
build_hint="run 'npm run build' and confirm out/index.html exists before deploying."
[ -d out ] || refuse "no out/ directory" "$build_hint"
[ -f out/index.html ] || refuse "out/index.html is missing (out/ is empty or the build is incomplete)" "$build_hint"
[ -f out/partners/index.html ] || refuse "out/partners/index.html is missing (the build is incomplete)" "$build_hint"

out_files=$(find out -type f | wc -l | tr -d '[:space:]')
if [ "$out_files" -lt "$MIN_OUT_FILES" ]; then
  refuse "out/ has only $out_files files, fewer than the minimum of $MIN_OUT_FILES (a normal build has about 330)" "$build_hint"
fi

echo "pages-deploy-check: OK ($(pwd) has functions/, package.json panamerica-auto-rentals, and out/ with $out_files files including index.html and partners/index.html)"
echo "pages-deploy-check: after deploying, confirm the log shows 'Uploading Functions bundle' and /api/portal/me returns 401."
