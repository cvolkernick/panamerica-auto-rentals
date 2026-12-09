#!/usr/bin/env bash
# The "deploy" script of "npm run deploy" (production Pages deploy).
#
# Proofs never call deploy; use `npx wrangler --version` directly.
#
# npm appends extra arguments ("npm run deploy -- --commit-hash <sha>") to the
# END of the deploy script string, and does not pass them to "predeploy". So
# the deploy script is exactly this one command: the forwarded arguments arrive
# here as "$@". This wrapper runs the guard with those arguments and only runs
# wrangler if the guard passes. Allowed extra arguments (for example
# --commit-hash <sha>) are forwarded to wrangler unchanged.
#
# wrangler is run ONLY from this repo's node_modules/.bin (installed by
# "npm ci" from the pinned devDependency). There is no PATH or global fallback:
# if the local wrangler is missing, the wrapper refuses.
#
# Do not add "&& ..." after this command in package.json: npm would append the
# forwarded arguments to that trailing command instead.

set -u

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "$here/.." && pwd)
local_wrangler="$repo_root/node_modules/.bin/wrangler"

bash "$here/pages-deploy-check.sh" "$@" || exit 1

if [ ! -f "$local_wrangler" ] || [ ! -x "$local_wrangler" ]; then
  echo "pages-deploy: REFUSING to deploy: local wrangler not found at $local_wrangler" >&2
  echo "pages-deploy: run 'npm ci' in the repo root to install the pinned wrangler. A global wrangler on PATH is never used." >&2
  exit 1
fi

exec "$local_wrangler" pages deploy out --project-name panamerica-site --branch main "$@"
