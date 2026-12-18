#!/usr/bin/env bash
# Build and (re)deploy EchoBeat from the checkouts in this folder. Each image
# is stamped with its own repo's commit, so /healthz reports it.
#
#   ./deploy.sh                    # everything
#   ./deploy.sh echobeat-web       # just one (dependencies are left running)
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

[ -f .env ] || { echo "ERROR: no .env here — copy .env.example and fill it in" >&2; exit 1; }
value() { sed -n "s/^$1=//p" .env | tail -1; }

stamp() { # PREFIX REPO_DIR
  local prefix=$1 g=(git -c safe.directory=* -C "$2")
  declare -gx "${prefix}_REVISION=$("${g[@]}" rev-parse HEAD)"
  declare -gx "${prefix}_EPOCH=$("${g[@]}" show -s --format=%ct HEAD)"
  if [ -n "$("${g[@]}" status --porcelain)" ]; then
    declare -gx "${prefix}_DIRTY=true"
  else
    declare -gx "${prefix}_DIRTY=false"
  fi
  echo "$2: $("${g[@]}" branch --show-current) @ $("${g[@]}" log -1 --format='%h %cd %s' --date=iso-local)"
}

stamp ECHO_WEB EchoWeb
stamp ECHO_SERVICE EchoService
stamp ECHO_MEDIA EchoMedia

# The private network has a fixed subnet because EchoService trusts it by
# address. Created once; an existing network is left as it is.
network=$(value ECHO_NETWORK)
subnet=$(value ECHO_TRUSTED_CIDR)
if ! docker network inspect "$network" >/dev/null 2>&1; then
  docker network create --subnet "$subnet" "$network" >/dev/null
  echo "created network $network ($subnet)"
fi
# EchoWeb's data volume (the client list) is also mounted into EchoService for
# forwarding, where it is external, so it has to exist before the first `up`.
data_volume=$(value ECHOBEAT_DATA_VOLUME); data_volume=${data_volume:-echobeat-web-data}
for volume in "$(value ECHO_MEDIA_VOLUME)" "$(value ECHO_SERVICE_LOGS_VOLUME)" "$data_volume"; do
  docker volume inspect "$volume" >/dev/null 2>&1 || { docker volume create "$volume" >/dev/null; echo "created volume $volume"; }
done

if [ $# -gt 0 ]; then
  docker compose up -d --build --no-deps "$@"
else
  docker compose up -d --build
fi

port=$(value ECHOBEAT_WEB_PORT); port=${port:-18170}
echo "Waiting for health..."
for _ in $(seq 60); do
  states=$(docker inspect -f '{{.State.Health.Status}}' echobeat-web echobeat-service echobeat-media echobeat-mysql 2>/dev/null || true)
  if [ "$(grep -c '^healthy$' <<<"$states")" = 4 ]; then
    curl -fsS "http://127.0.0.1:$port/healthz" && echo
    exit 0
  fi
  sleep 3
done
docker compose ps
echo "ERROR: not healthy after 180s" >&2
exit 1
