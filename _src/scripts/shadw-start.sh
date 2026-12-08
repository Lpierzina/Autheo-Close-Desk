#!/bin/sh
set -eu

# Opt-in for one diagnostic rollout if no runtime console is available.
# A failed check still leaves Node up for liveness and its normal readiness probe.
if [ "${CLOSE_DESK_DB_CHECK_ON_START:-false}" = true ]; then
  npm run db:check || :
fi

exec node scripts/serve.mjs
