#!/usr/bin/env bash
# Repo-level check entry: the same two gates every change is verified with (tsc + node test).
# PiLot's check-guard runs this before a turn's answer stands; run it yourself before claiming done.
set -euo pipefail
cd "$(dirname "$0")/.."

LOG="${TMPDIR:-/tmp}/pilot-check.log"

npx tsc --noEmit 2>&1 | tee "$LOG"
npm test 2>&1 | tee -a "$LOG"
