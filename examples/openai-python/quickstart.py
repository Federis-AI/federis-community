# Copyright (c) 2026 AI Arsenal Private Limited.
# SPDX-License-Identifier: Apache-2.0
"""Quickstart: Connect the official OpenAI Python SDK to Federis AI.

Demonstrates governed /v1/chat/completions ingress, response trace-header
extraction, and tamper-evident audit ledger lookup via GET /api/audit.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

from openai import APIConnectionError, APIError, APITimeoutError, OpenAI

REQUEST_TIMEOUT_SECONDS = 30.0
AUDIT_TIMEOUT_SECONDS = 15.0


def fetch_audit_verification(base_url: str, trace_id: str, user_id: str, auth_token: str | None) -> None:
    """Query the Federis audit ledger for events tied to trace_id."""
    query = urllib.parse.urlencode({"traceId": trace_id})
    audit_url = f"{base_url.rstrip('/')}/api/audit?{query}"
    # user_id is the demo user the request ran as; only read when sign-in is disabled.
    headers = {"Accept": "application/json", "x-federis-user-id": user_id}
    if auth_token:
        headers["Authorization"] = f"Bearer {auth_token}"

    request = urllib.request.Request(audit_url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=AUDIT_TIMEOUT_SECONDS) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            print(
                f"\n[audit] HTTP {exc.code}: /api/audit requires AUDITOR or PLATFORM_ADMIN "
                "credentials (set FEDERIS_AUDIT_TOKEN in Keycloak-enabled environments)."
            )
            return
        print(f"\n[audit] Lookup returned HTTP {exc.code}: {exc.reason}", file=sys.stderr)
        return
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        print(f"\n[audit] Could not query {audit_url}: {exc}", file=sys.stderr)
        return

    verification = payload.get("verification", {})
    events = payload.get("events", [])
    print("\n--- Audit Chain Verification ---")
    print(f"verified        : {verification.get('verified')}")
    print(f"ledger events   : {verification.get('eventCount')}")
    print(f"chainHeadHash   : {verification.get('chainHeadHash')}")
    print(f"trace events    : {len(events)} matched for traceId={trace_id}")
    for event in events[:5]:
        print(f"  - [{event.get('type')}] {event.get('summary')}")


def main() -> int:
    base_url = os.getenv("FEDERIS_BASE_URL", "http://localhost:4000").rstrip("/")
    api_key = os.getenv("FEDERIS_API_KEY", "local-demo-key")
    model = os.getenv("FEDERIS_MODEL", "federis-secure-mini")
    user_id = os.getenv("FEDERIS_USER_ID", "admin-fc28dc13")
    audit_token = os.getenv("FEDERIS_AUDIT_TOKEN")

    client = OpenAI(
        base_url=f"{base_url}/v1",
        api_key=api_key,
        timeout=REQUEST_TIMEOUT_SECONDS,
        max_retries=1,
    )

    # Synthetic contact details show how pre-guardrails sanitize sensitive inputs
    # before upstream inference sees the prompt.
    prompt = (
        "Summarize recommended UPI fraud monitoring controls, and confirm "
        "whether synthetic contact ops-analyst@example.invalid was masked."
    )

    try:
        raw_response = client.chat.completions.with_raw_response.create(
            model=model,
            user=user_id,
            messages=[{"role": "user", "content": prompt}],
            extra_headers={"x-federis-user-id": user_id},
        )
    except APITimeoutError as exc:
        print(f"Request timed out after {REQUEST_TIMEOUT_SECONDS}s: {exc}", file=sys.stderr)
        return 1
    except APIConnectionError as exc:
        print(
            f"Could not reach Federis at {base_url}. Is 'docker compose up' running? ({exc})",
            file=sys.stderr,
        )
        return 1
    except APIError as exc:
        print(f"Federis governance/API error ({exc.status_code}): {exc.message}", file=sys.stderr)
        return 1

    trace_id = raw_response.headers.get("x-federis-trace-id", "")
    request_id = raw_response.headers.get("x-federis-request-id", "")
    completion = raw_response.parse()
    answer = completion.choices[0].message.content if completion.choices else ""

    print("--- Federis Governed Completion ---")
    print(f"HTTP status            : {raw_response.status_code}")
    print(f"x-federis-trace-id     : {trace_id or '(not present)'}")
    print(f"x-federis-request-id   : {request_id or '(not present)'}")
    print(f"model                  : {completion.model}")
    print(f"\nAssistant reply:\n{answer}")

    if trace_id:
        fetch_audit_verification(base_url, trace_id, user_id, audit_token)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
