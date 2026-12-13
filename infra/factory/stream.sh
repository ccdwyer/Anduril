#!/bin/sh
set -eu
export NATS_URL="$(cat /run/secrets/nats-url)"
# JetStream creation is idempotent for equivalent configuration. Refuse an
# incompatible existing stream instead of deleting or mutating its contents.
response=$(nats request --raw --timeout 10s '$JS.API.STREAM.CREATE.FACTORY_JOBS' \
  '{"name":"FACTORY_JOBS","subjects":["factory.jobs.*"],"storage":"file","retention":"limits","max_age":604800000000000,"max_bytes":1073741824,"num_replicas":1,"duplicate_window":120000000000}')
printf '%s' "$response" | jq -e '
  .error == null and .config.name == "FACTORY_JOBS" and
  .config.subjects == ["factory.jobs.*"] and .config.storage == "file" and
  .config.max_age == 604800000000000 and .config.max_bytes == 1073741824
' >/dev/null || { echo 'Factory JetStream initialization failed. Inspect the existing stream configuration.' >&2; exit 1; }
echo 'FACTORY_JOBS is ready'
