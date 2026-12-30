#!/bin/bash
# Extract only the checksum-verified bundle under /opt/tm2d/source before running.
set -Eeuo pipefail
umask 077
cd /opt/tm2d/source
test "$EUID" = 0
export PATH=/usr/sbin:/usr/bin:/sbin:/bin DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROJECT_NAME
R=/opt/tm2d
mkdir "$R/log" "$R/private" "$R/state" "$R/ca"
L=$R/log
exec 3>&1
exec >>"$L/steps" 2>&1
touch "$R/progress"
chmod 644 "$R/progress"
note(){ echo "$*" >&3; echo "$*"; echo "$*" >> "$R/progress"; }
trap 'note "STOP line $LINENO in ${BASH_SOURCE[0]}. Preserve this installation."' ERR
export RELEASE=tm2d-a SECRET_DIR=$R/private CADDY_STATE=$R/state SUBNET=172.29.214 DB_NAME=tm_2d_test KEY_ID=trial LOCK_TIMEOUT=2
D=$SECRET_DIR
dc(){ docker compose -p tm2d -f deploy/stack.yaml -f deploy/verify.yaml "$@"; }
restore(){ DB_NAME=tm_restore_test SUBNET=172.29.215 docker compose -p tm2drestore -f deploy/stack.yaml -f deploy/verify.yaml "$@"; }
measure(){ note "UTC $(date -u +%FT%TZ) free KiB $(df -Pk / | awk 'END{print $4}')"; date -u; df -Pk /; free -m; test "$(df -Pm / | awk 'END{print $4}')" -gt 15360; }
measure
test -z "$(docker ps -aq --filter name=tm2d)"
test -z "$(docker volume ls -q --filter name=tm2d)"
test -z "$(docker network ls -q --filter name=tm2d)"
test -z "$(ss -lntH '( sport = :18080 or sport = :18443 )')"
test "$(docker info -f '{{.LoggingDriver}}')" = local
test "$(docker inspect -f '{{.State.Health.Status}}' tm2c-mysql-1)" = healthy
test "$(docker inspect -f '{{.State.Running}}' tm2c-mysql-1)" = true
docker inspect -f '{{.State.StartedAt}}' tm2c-mysql-1 > "$L/previous"
for name in trackme-build:tm2d-a trackme-api:tm2d-a trackme-api:tm2d-b trackme-migrate:tm2d-a trackme-checks:tm2d-a; do
 if docker image inspect "$name" >/dev/null 2>&1; then exit 1; fi
done
chmod 755 deploy src prisma test
test "$(stat -c %a "$R")" = 711
test -z "$(ip route | grep -E '^172\.29\.(214|215)\.' || true)"
chmod 644 deploy/{Caddyfile,policy.caddy,test.caddy,init.sh}
mkdir "$CADDY_STATE"/{data,config}
chown 1000:1000 "$CADDY_STATE"/{data,config}
for role in admin runtime migration; do openssl rand -hex 32 > "$D/$role"; done
printf '{"trial":"%s"}\n' "$(openssl rand -base64 32)" > "$D/jwt"
openssl rand -hex 48 > "$R/ca/backup"
cert(){
 local n=$1 dns=$2
 openssl req -x509 -newkey rsa:3072 -nodes -days 45 -subj "/CN=tm2d-$n-ca" -keyout "$R/ca/$n.key" -out "$D/${n}_ca" 2>/dev/null
 openssl req -newkey rsa:2048 -nodes -subj "/CN=$dns" -keyout "$D/${n}_key" -out "$R/ca/$n.csr" 2>/dev/null
 printf 'subjectAltName=DNS:%s%s\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' "$dns" "${3:-}" > "$R/ca/$n.ext"
 openssl x509 -req -in "$R/ca/$n.csr" -CA "$D/${n}_ca" -CAkey "$R/ca/$n.key" -set_serial 1001 -days 30 -extfile "$R/ca/$n.ext" -out "$D/${n}_cert"
 openssl verify -CAfile "$D/${n}_ca" -verify_hostname "$dns" "$D/${n}_cert"
}
cert db db ,IP:127.0.0.1
cert edge api.devortale.co.uk
# Parent is 0700 root. Only individually mounted files are visible to container users.
chmod 0444 "$D"/*
dc --profile maintenance config -q
docker compose -p tmproduction -f deploy/stack.yaml -f deploy/public.yaml --profile maintenance config -q
note "Configuration and test PKI ready"
for target in build checks migrate runtime; do
 measure
 case "$target" in
 build) tag=trackme-build:tm2d-a;;
 runtime) tag=trackme-api:tm2d-a;;
 *) tag=trackme-$target:tm2d-a;;
 esac
 docker build --target "$target" -t "$tag" . > "$L/build-$target" 2>&1
 note "Built $target"
done
docker build --target runtime --label org.trackme.rehearsal=b -t trackme-api:tm2d-b . > "$L/build-b" 2>&1
dc pull db caddy
note "Pinned MySQL and Caddy images available"
docker run --name tm2d-caddy-validate --network none -v "$PWD/deploy:/cfg:ro" "$(dc config --format json | python3 -c 'import json,sys;print(json.load(sys.stdin)["services"]["caddy"]["image"])')" caddy adapt --config /cfg/Caddyfile --adapter caddyfile --validate >/dev/null
note "Caddy public configuration validated offline"
dc up -d --wait --wait-timeout 180 db
note "Isolated database healthy"
db=$(dc ps -q db)
rootdb(){ docker exec -i "$1" sh -ec 'export MYSQL_PWD="$(cat /run/secrets/admin)"; exec mysql -uroot --protocol=socket -NB "$MYSQL_DATABASE"'; }
test -z "$(rootdb "$db" <<< "SHOW TABLES")"
for op in deploy status drift; do
 dc run -T --no-deps --name "tm2d-$op" migrate "$op"
done
note "Schema deployed, status and drift verified"
dc up -d --no-recreate --wait --wait-timeout 180 api caddy
api=$(dc ps -q api)
edge=$(dc ps -q caddy)
measure
source deploy/check.sh
