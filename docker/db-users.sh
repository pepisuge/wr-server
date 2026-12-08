#!/bin/bash
# Runs once, after the schema scripts, when the DB volume is created: one account per server with only what its code
# uses (no DELETE, no DDL). The servers never connect as root.
set -e
docker_process_sql <<EOSQL
CREATE USER IF NOT EXISTS 'wr_auth'@'%' IDENTIFIED BY '${AUTH_DB_PASSWORD}';
GRANT SELECT, UPDATE ON masterserver.users TO 'wr_auth'@'%';
CREATE USER IF NOT EXISTS 'wr_game'@'%' IDENTIFIED BY '${GAME_DB_PASSWORD}';
GRANT SELECT, INSERT, UPDATE ON wres2.* TO 'wr_game'@'%';
GRANT SELECT, INSERT, UPDATE ON masterserver.users TO 'wr_game'@'%';
EOSQL
