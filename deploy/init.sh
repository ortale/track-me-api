#!/bin/bash
# Sourced by the official MySQL entrypoint only on a fresh volume.
(
set -eu
[[ "$MYSQL_DATABASE" =~ ^tm_[a-z0-9_]+$ ]] || exit 1
a=$(cat /run/secrets/runtime)
m=$(cat /run/secrets/migration)
[[ "$a" =~ ^[a-f0-9]{64}$ && "$m" =~ ^[a-f0-9]{64}$ && "$a" != "$m" ]] || exit 1
# The image helper reads optional positional parameters without nounset guards.
# Limit the option change to this subshell, after validating all inputs.
set +u
docker_process_sql --database="$MYSQL_DATABASE" <<SQL
CREATE USER 'tm_runtime'@'%' IDENTIFIED BY '$a' REQUIRE SSL;
CREATE USER 'tm_migration'@'%' IDENTIFIED BY '$m' REQUIRE SSL;
GRANT SELECT,INSERT,UPDATE,DELETE ON \`$MYSQL_DATABASE\`.* TO 'tm_runtime'@'%';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,ALTER,INDEX,DROP,REFERENCES ON \`$MYSQL_DATABASE\`.* TO 'tm_migration'@'%';
SQL
)
