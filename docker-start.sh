#!/bin/sh
set -e

# Start the bundled Redis unless an external one is configured.
# noeviction: BullMQ must never have its keys evicted. No persistence: this Redis holds only hot state.
if [ -z "$REDIS_URL" ]; then
  redis-server --daemonize yes --bind 127.0.0.1 --port 6379 --save '' --appendonly no \
    --maxmemory "${BUNDLED_REDIS_MAXMEMORY:-128mb}" --maxmemory-policy noeviction
  until redis-cli -p 6379 ping >/dev/null 2>&1; do sleep 0.2; done
  export REDIS_URL=redis://127.0.0.1:6379
fi

exec node dist/main.js
