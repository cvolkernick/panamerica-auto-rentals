#!/usr/bin/env bash
# The "deploy" script of "npm run deploy" (production Pages deploy).
#
# npm appends extra arguments ("npm run deploy -- --commit-hash <sha>") to the
# END of the deploy script string, and does not pass them to "predeploy". So
# the deploy script is exactly this one command: the forwarded arguments arrive
# here as "$@". This wrapper runs the guard with those arguments and only runs
# wrangler if the guard passes. Allowed extra arguments (for example
# --commit-hash <sha>) are forwarded to wrangler unchanged.
#
# Do not add "&& ..." after this command in package.json: npm would append the
# forwarded arguments to that trailing command instead.

set -u

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

bash "$here/pages-deploy-check.sh" "$@" || exit 1

exec wrangler pages deploy out --project-name panamerica-site --branch main "$@"
