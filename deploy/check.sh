# Sourced exclusively by verify.sh against the new isolated application.
note "Private application and Caddy healthy"
test "$(docker exec "$api" id -u)" = 1000
test -z "$(docker port "$api")"
test -z "$(docker port "$db")"
test "$(dc port caddy 8443)" = 127.0.0.1:18443
test "$(dc port caddy 8080)" = 127.0.0.1:18080
docker exec "$api" node runtime.cjs probe
docker exec "$api" sh -ec 'test ! -e .env && test ! -e .git && test ! -e test && test ! -e node_modules/typescript && test ! -e node_modules/prisma && test ! -e /run/secrets/admin && test ! -e /run/secrets/migration'
docker exec "$edge" caddy version
docker exec "$api" node -v
rootdb "$db" <<< "SELECT VERSION(),@@require_secure_transport,@@innodb_lock_wait_timeout"
domain=api.devortale.co.uk
request(){
 curl -sS --noproxy '*' --max-time 12 --resolve "$domain:18443:127.0.0.1" --cacert "$D/edge_ca" -o /dev/null -w '%{http_code}' "$@"
}
base=https://$domain:18443/api/v1
live(){ test "$(request "$base/health")" = 200; }
ready(){ docker exec "$edge" wget -T 5 -qO- http://127.0.0.1:8090/ready | grep -q '"ready"'; }
eventually(){
 for i in $(seq 1 60); do if "$@"; then return 0; fi; sleep 2; done
 return 1
}
live
ready
test "$(curl -sS --noproxy '*' --max-time 5 --resolve "$domain:18080:127.0.0.1" -w '%{redirect_url}' -o /dev/null "http://$domain:18080/api/v1/health")" = "$base/health"
for route in auth/register auth/login auth/reset-password auth/verify-email auth/resend-verification auth/forgot-password auth/me auth/account auth/sessions profile contact journeys health/ready ../v2/journeys; do
 for method in GET POST; do
  test "$(request -X "$method" "$base/$route")" = 404
 done
done
test "$(request -X POST "$base/health")" = 404
test "$(request -H 'X-Forwarded-For: invalid, 127.0.0.1' -H 'X-Forwarded-Proto: http' -H 'Forwarded: for=bad' -H 'Authorization: Bearer tm2d-canary' -H 'Cookie: id=tm2d-canary' "$base/health?x=tm2d-canary")" = 200
test "$(request -H 'Host: bad.invalid' "$base/health")" = 421
test "$(curl -sS --noproxy '*' --max-time 5 -H 'Host: bad.invalid' -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/api/v1/health)" = 421
note "Unapproved HTTP Host and HTTPS Host/SNI mismatch rejected with 421"
docker logs "$edge" 2>&1 | python3 -c 'import sys; s=sys.stdin.read();assert "tm2d-canary" not in s and "http.log.access" in s'
# A second peer on the private proxy network cannot forge Caddy or reach MySQL.
docker run --name tm2d-peer --network tm2d_proxy --cap-drop ALL --entrypoint node trackme-api:tm2d-a -e '
(async()=>{
 const r=await fetch("http://api:3000/api/v1/health",{headers:{"x-forwarded-proto":"https","x-forwarded-for":"127.0.0.1"}});
 if(r.status!==403)process.exit(1);
 const s=require("net").connect(3306,process.argv[1]);s.on("connect",()=>process.exit(2));s.on("error",()=>process.exit(0));s.setTimeout(3000,()=>process.exit(0));
})()' "$(docker inspect -f '{{(index .NetworkSettings.Networks "tm2d_storage").IPAddress}}' "$db")"
docker exec "$api" node -e 'require("dns").lookup("db",(e,ip)=>{if(e||!ip)process.exit(1)})'
docker exec -i "$api" node - < deploy/tls-check.cjs
note "HTTPS, route restrictions, proxy trust, network and database TLS checks passed"
# Tests share only the fresh DB network namespace for the suite's loopback guard.
docker run --network "container:$db" --name tm2d-tests --cap-drop ALL --security-opt no-new-privileges --memory 1200m --pids-limit 180 \
 -v "$D/runtime:/run/secrets/runtime:ro" -v "$D/db_ca:/run/secrets/db_ca:ro" \
 -e NODE_ENV=test -e MYSQL_TEST_REQUIRE_TLS=1 -e MYSQL_TLS_CA_FILE=/run/secrets/db_ca -e MYSQL_TEST_RESTART_COMPOSE=0 \
 trackme-checks:tm2d-a node -e '
const password=require("fs").readFileSync("/run/secrets/runtime","utf8").trim();
const url="mysql://tm_runtime:"+password+"@127.0.0.1:3306/tm_2d_test";
const p=require("child_process").spawnSync("npm",["run","test:mysql"],{encoding:"utf8",timeout:180000,env:{...process.env,DATABASE_URL:url,MYSQL_TEST_DATABASE_URL:url}});
const totals=p.stdout.split("\n").filter(l=>/^ℹ (tests|pass|fail|skipped|cancelled) [0-9]+$/.test(l));
console.log(totals);if(p.status!==0||!totals.includes("ℹ pass 31")||!totals.includes("ℹ skipped 0"))process.exit(1)'
note "31 TLS integration checks passed"
rootdb "$db" <<'SQL'
INSERT INTO User(id,name,updatedAt) VALUES ('tm2d-synthetic','Synthetic',NOW(3));
INSERT INTO Journey(id,userId,name,startedAt,updatedAt,protocolVersion,clientJourneyId,lifecycleState,lifecycleVersion,finalGpsSequence) VALUES ('tm2d-route','tm2d-synthetic','Fixture',NOW(3),NOW(3),2,UUID(),'FINISHED',2,1);
INSERT INTO JourneyPoint(id,journeyId,latitude,longitude,recordedAt,clientPointId,sequence) VALUES ('tm2d-point','tm2d-route',1,1,NOW(3),UUID(),1);
SQL
verify_data(){
 test "$(rootdb "$1" <<< "SELECT COUNT(*) FROM JourneyPoint p JOIN Journey j ON j.id=p.journeyId JOIN User u ON u.id=j.userId WHERE u.id='tm2d-synthetic' AND j.protocolVersion=2 AND p.sequence=1 AND j.finalGpsSequence=1")" = 1
 test "$(rootdb "$1" <<< 'SELECT COUNT(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')" = 6
}
verify_data "$db"
archive=$(bash deploy/backup.sh "$db" "$DB_NAME" "$R/backups" "$R/ca/backup")
restore up -d --no-recreate --wait --wait-timeout 180 db
other=$(restore ps -q db)
test "$db" != "$other"
bash deploy/restore.sh "$other" "$archive" "$R/ca/backup"
verify_data "$other"
test "$(rootdb "$db" <<< 'SELECT GROUP_CONCAT(checksum ORDER BY migration_name) FROM _prisma_migrations')" = "$(rootdb "$other" <<< 'SELECT GROUP_CONCAT(checksum ORDER BY migration_name) FROM _prisma_migrations')"
test "$(rootdb "$other" <<< 'SELECT DATABASE()')" = tm_restore_test
test "$(rootdb "$other" <<< "SELECT COUNT(*) FROM User WHERE id='absent'")" = 0
test "$(rootdb "$other" <<< "SELECT COUNT(*) FROM Journey WHERE id='test-orphan'")" = 0
errfile=$(mktemp "$L/constraint.XXXXXXXX")
if rootdb "$other" <<< "START TRANSACTION; INSERT INTO Journey(id,userId,name,startedAt,updatedAt) VALUES ('test-orphan','absent','Synthetic orphan',NOW(),NOW()); ROLLBACK;" 2>"$errfile"; then exit 1; fi
grep -q 'ERROR 1452 ' "$errfile"
grep -q 'Journey_userId_fkey' "$errfile"
test "$(rootdb "$other" <<< "SELECT COUNT(*) FROM Journey WHERE id='test-orphan'")" = 0
note "Restored Journey_userId_fkey rejected orphan with MySQL 1452; no row retained"
restore run -T --no-deps --name tm2d-restore-drift migrate drift
note "Encrypted backup, independent restoration and constraints passed"
dc stop db
if ready; then exit 1; fi
live
dc start db
eventually ready
verify_data "$db"
test "$(dc ps -q api)" = "$api"
# Rehearse switching between two immutable builds of the same compatible schema.
dc stop api
test "$(docker inspect -f '{{.State.ExitCode}}' "$api")" = 0
docker logs "$api" 2>&1 | grep 'SIGTERM received'
docker create --name tm2d-candidate --network tm2d_proxy --network-alias api --ip "$SUBNET.4" --read-only --cap-drop ALL --security-opt no-new-privileges --memory 768m --pids-limit 160 --log-driver local \
 -v "$D/runtime:/run/secrets/runtime:ro" -v "$D/db_ca:/run/secrets/db_ca:ro" -v "$D/jwt:/run/secrets/jwt:ro" \
 -e API_BIND_ADDRESS="$SUBNET.4" -e TRUSTED_PROXY_IP="$SUBNET.2" -e AUTH_TRUST_PROXY=true -e CORS_ORIGIN=https://devortale.co.uk -e JWT_ISSUER=https://api.devortale.co.uk -e JWT_AUDIENCE=trackme-api -e JWT_ACTIVE_KEY_ID=trial -e DB_NAME="$DB_NAME" trackme-api:tm2d-b
docker network connect tm2d_storage tm2d-candidate
docker start tm2d-candidate
eventually ready
live
docker stop -t 20 tm2d-candidate
dc start api
eventually ready
live
verify_data "$db"
test "$(dc ps -q api)" = "$api"
test "$(docker inspect -f '{{.State.StartedAt}}' tm2c-mysql-1)" = "$(cat "$L/previous")"
docker inspect "$api" "$edge" "$db" | python3 deploy/scan.py
docker export "$api" | python3 deploy/scan.py --export
docker history --no-trunc trackme-api:tm2d-a | python3 deploy/scan.py
docker image inspect -f '{{.Id}}' trackme-api:tm2d-a trackme-api:tm2d-b
measure
note "TM2D PASS - isolated rehearsal only"
