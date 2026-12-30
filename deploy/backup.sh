#!/bin/bash
# Pass a Compose MySQL container ID, schema, empty output directory and key file.
set -euo pipefail
umask 077
trap 'echo "BACKUP FAILED at line $LINENO" >&2' ERR
id=$1 schema=$2 dest=$3 key=$4
[[ "$schema" =~ ^tm_[a-z0-9_]+$ && -s "$key" ]]
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id")" = db
test "$(docker exec "$id" printenv MYSQL_DATABASE)" = "$schema"
mkdir -p "$dest"
test "$(du -sm "$dest" | cut -f1)" -lt 8192
test "$(df -Pm "$dest" | awk 'END{print $4}')" -gt 4096
dir=$(mktemp -d "$dest/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")
export GNUPGHOME="$dir/gpg"
mkdir -m700 "$GNUPGHOME"
# Never stage a plaintext dump. A partial run has no checksum manifest.
docker exec "$id" sh -ec 'export MYSQL_PWD="$(cat /run/secrets/admin)"; exec mysqldump -u root --protocol=socket --single-transaction --quick --no-tablespaces --skip-lock-tables --skip-add-locks --skip-add-drop-table --set-gtid-purged=OFF --hex-blob --default-character-set=utf8mb4 "$MYSQL_DATABASE"' |
 gzip -c |
 (ulimit -f 1048576; gpg --batch --pinentry-mode loopback --passphrase-file "$key" --no-symkey-cache --symmetric --cipher-algo AES256 --output "$dir/data.gpg")
gpg --batch --pinentry-mode loopback --passphrase-file "$key" --no-symkey-cache --decrypt "$dir/data.gpg" | gzip -t
(cd "$dir"; sha256sum data.gpg > SHA256SUMS)
echo "$dir"
