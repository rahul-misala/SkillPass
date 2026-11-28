#!/bin/sh
# Runs once, on an empty data volume. One database + one login role per service
# (README 3.2: each service owns its data; CLAUDE.md: never query another service's DB).
set -eu

create_service_db() {
  db="$1"; user="$2"; pw="$3"
  echo "creating ${db} owned by ${user}"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<EOSQL
CREATE ROLE ${user} LOGIN PASSWORD '${pw}';
CREATE DATABASE ${db} OWNER ${user};
REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO ${user};
EOSQL
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${db}" <<EOSQL
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO ${user};
EOSQL
}

create_service_db workflow_db     workflow_user     "${WORKFLOW_DB_PASSWORD}"
create_service_db certificate_db  certificate_user  "${CERTIFICATE_DB_PASSWORD}"
create_service_db notification_db notification_user "${NOTIFICATION_DB_PASSWORD}"
create_service_db verification_db verification_user "${VERIFICATION_DB_PASSWORD}"
