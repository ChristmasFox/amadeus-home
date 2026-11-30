#!/bin/sh
set -u

while :; do
  /usr/sbin/ano-snapshot-once scheduled || logger -t ano-snapshot "scheduled_snapshot_failed"
  sleep 300
done
