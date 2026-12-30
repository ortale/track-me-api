#!/bin/bash
set -euo pipefail
umask 077
trap 'echo "RESTORE FAILED at line $LINENO" >&2' ERR
target=$1 dir=$2 key=$3
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$target")" = tm2drestore
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$target")" = db
test "$(docker exec "$target" printenv MYSQL_DATABASE)" = tm_restore_test
test "$(docker exec "$target" sh -ec 'export MYSQL_PWD="$(cat /run/secrets/admin)"; mysql -uroot -N -B "$MYSQL_DATABASE" -e "SHOW TABLES"')" = ""
(cd "$dir"; sha256sum -c SHA256SUMS)
export GNUPGHOME="$dir/gpg"
decrypt(){ gpg --batch --pinentry-mode loopback --passphrase-file "$key" --no-symkey-cache --decrypt "$dir/data.gpg"; }
decrypt | gzip -t
decrypt | gzip -dc | docker exec -i "$target" sh -ec 'export MYSQL_PWD="$(cat /run/secrets/migration)"; exec mysql -utm_migration -h db --ssl-mode=VERIFY_IDENTITY --ssl-ca=/run/secrets/db_ca --binary-mode "$MYSQL_DATABASE"'
