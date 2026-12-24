#!/usr/bin/env bash
# Repo-level check entry: the gates every change is verified with.
# PiLot's check-guard runs this before a turn's answer stands; run it yourself before claiming done.
set -euo pipefail
cd "$(dirname "$0")/.."

LOG="${TMPDIR:-/tmp}/pilot-check.log"

npx tsc --noEmit 2>&1 | tee "$LOG"
npm test 2>&1 | tee -a "$LOG"

# Go modules: agentctl CLI, feishu gateway, and the client (headless tests run here).
(cd agentctl && go test ./...) 2>&1 | tee -a "$LOG"
(cd feishu-gw && go test ./...) 2>&1 | tee -a "$LOG"
(cd client-go && go test ./...) 2>&1 | tee -a "$LOG"

# Contract eval: quietCatch ratchet + env/README drift stay in the default gate.
node evals/run.ts --suite contract 2>&1 | tee -a "$LOG"
