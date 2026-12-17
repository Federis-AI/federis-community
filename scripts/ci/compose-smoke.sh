#!/usr/bin/env bash
# Copyright (c) 2026 AI Arsenal Private Limited.
# SPDX-License-Identifier: Apache-2.0
#
# Runs the README quickstart against a running stack and fails on the first
# step that does not behave as documented:
#   1. GET /health/ready answers 200 (waits up to FEDERIS_SMOKE_WAIT_SECONDS)
#   2. POST /v1/chat/completions answers the prompt (200, finish_reason stop)
#      with an x-federis-request-id header
#   3. GET /api/audit?requestId=... lists that request's events, chain verified
#   4. the Admin Console and Chat Workspace answer 200
#
# CI starts the stack with docker compose first (see .github/workflows/ci.yml).
# Point it at any other stack with FEDERIS_BASE_URL, FEDERIS_ADMIN_URL and
# FEDERIS_CHAT_URL; leave a URL empty to skip that check.

set -euo pipefail

BASE_URL="${FEDERIS_BASE_URL:-http://localhost:4000}"
ADMIN_URL="${FEDERIS_ADMIN_URL-http://localhost:5174}"
CHAT_URL="${FEDERIS_CHAT_URL-http://localhost:5175}"
USER_ID="${FEDERIS_USER_ID:-admin-fc28dc13}"
WAIT_SECONDS="${FEDERIS_SMOKE_WAIT_SECONDS:-300}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

wait_for() {
  local url="$1" deadline=$((SECONDS + WAIT_SECONDS)) status
  until status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$url")" && [ "$status" = 200 ]; do
    [ "$SECONDS" -lt "$deadline" ] || fail "$url did not answer 200 within ${WAIT_SECONDS}s (last status ${status:-none})"
    sleep 3
  done
  echo "ok: $url answers 200"
}

wait_for "$BASE_URL/health/ready"

status="$(curl -s --max-time 60 -o "$work/chat.json" -D "$work/chat.headers" -w '%{http_code}' \
  "$BASE_URL/v1/chat/completions" \
  -H 'Content-Type: application/json' \
  -H "x-federis-user-id: $USER_ID" \
  -d "{\"model\":\"federis-secure-mini\",\"user\":\"$USER_ID\",\"messages\":[{\"role\":\"user\",\"content\":\"Summarize UPI fraud controls without exposing customer account numbers.\"}]}")"
[ "$status" = 200 ] || fail "chat completion answered $status: $(head -c 500 "$work/chat.json")"
request_id="$(tr -d '\r' < "$work/chat.headers" | awk -F': ' 'tolower($1) == "x-federis-request-id" { print $2 }')"
[ -n "$request_id" ] || fail "chat completion has no x-federis-request-id header"
# A refusal is also a 200, with finish_reason "content_filter"; the quickstart
# must get an answer.
jq -e '.choices[0].finish_reason == "stop" and (.choices[0].message.content | length > 0)' "$work/chat.json" >/dev/null \
  || fail "chat completion was not answered: $(jq -c '.choices[0] | {finish_reason, content: .message.content[0:300]}' "$work/chat.json")"
echo "ok: chat completion answered 200, request $request_id"

status="$(curl -s --max-time 30 -o "$work/audit.json" -w '%{http_code}' \
  -H "x-federis-user-id: $USER_ID" "$BASE_URL/api/audit?requestId=$request_id")"
[ "$status" = 200 ] || fail "audit lookup answered $status: $(head -c 500 "$work/audit.json")"
events="$(jq '.events | length' "$work/audit.json")"
[ "$events" -gt 0 ] || fail "audit lookup lists no events for request $request_id"
jq -e '.verification.verified == true' "$work/audit.json" >/dev/null || fail "audit chain is not verified"
echo "ok: audit lists $events events for the request, chain verified"

[ -z "$ADMIN_URL" ] || wait_for "$ADMIN_URL/"
[ -z "$CHAT_URL" ] || wait_for "$CHAT_URL/"
echo "PASS: quickstart"
