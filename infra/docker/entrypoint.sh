#!/bin/sh
# Container entrypoint: migrate, then become the application.
#
# Migrations belong in a pre-deploy step, where a failure stops the release
# before the new version takes traffic. Render only offers that on paid
# instance types, and this runs on the free one, so the next safest place is
# here — before the process that would serve requests against a schema it
# does not match.
#
# What that costs, stated plainly: this runs on every boot rather than once
# per release, and a free instance boots often, because Render stops it after
# fifteen idle minutes. The migration runner is built for that — it takes a
# session advisory lock, checks a ledger, and does nothing when there is
# nothing to do — so the ordinary case is a few hundred milliseconds and two
# queries. It is still a worse place than pre-deploy, and the day this moves
# to a paid instance it should move back.
#
# `set -e` matters: if the schema cannot be brought up to date, this must not
# go on to start an API against the old one.

set -e

if [ "${RUN_MIGRATIONS_ON_BOOT}" = "true" ]; then
  echo "[entrypoint] applying database migrations"
  node node_modules/@influcon/db/dist/migrate.js
  echo "[entrypoint] schema is current"
fi

# exec, not a plain call: the application replaces this shell and so receives
# SIGTERM directly. A shell that stays as the parent would swallow it, and
# the container would be killed rather than closed — dropping in-flight
# requests and abandoning jobs mid-flight.
exec "$@"
