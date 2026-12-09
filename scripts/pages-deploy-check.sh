#!/usr/bin/env bash
# Guard for Panamerica Pages deploys. Run it from the repo root before
# "wrangler pages deploy out ...". It refuses (exit 1) unless the current
# directory has functions/ and a package.json named panamerica-auto-rentals.
#
# Why: on 2026-12-09 deploy 24f6e895 was run from another directory. Wrangler
# finds functions/ relative to the working directory, so the Functions bundle
# was dropped and the portal API returned 404. See the deploy log check below:
# a good deploy log contains "Uploading Functions bundle".
set -u

fail() {
  echo "pages-deploy-check: REFUSING to deploy: $1" >&2
  echo "pages-deploy-check: cd to the repo root (where functions/ lives) and retry." >&2
  exit 1
}

[ -d functions ] || fail "no functions/ directory in $(pwd)"
[ -f functions/_middleware.ts ] || fail "functions/_middleware.ts is missing in $(pwd)"
[ -f package.json ] || fail "no package.json in $(pwd)"

name=$(node -e 'try{process.stdout.write(String(require(process.cwd()+"/package.json").name||""))}catch(e){}' 2>/dev/null)
[ "$name" = "panamerica-auto-rentals" ] || fail "package.json name is '$name', expected 'panamerica-auto-rentals'"

[ -d out ] || fail "no out/ directory; run npm run build first"

echo "pages-deploy-check: OK ($(pwd) has functions/ and package.json panamerica-auto-rentals)"
echo "pages-deploy-check: after deploying, confirm the log shows 'Uploading Functions bundle' and /api/portal/me returns 401."
