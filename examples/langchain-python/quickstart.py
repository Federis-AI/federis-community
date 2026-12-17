# Copyright (c) 2026 AI Arsenal Private Limited.
# SPDX-License-Identifier: Apache-2.0
"""Quickstart: Route LangChain ChatOpenAI calls through Federis AI governance.

Every LangChain invocation passes through Federis policy evaluation,
sovereignty routing, pre/post guardrails, and hash-chained audit logging.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

from langchain_core.messages import HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI

REQUEST_TIMEOUT_SECONDS = 30.0
AUDIT_TIMEOUT_SECONDS = 15.0


def fetch_latest_audit_summary(base_url: str, user_id: str, auth_token: str | None) -> None:
    """Verify hash-chain health and display the most recent governed audit events."""
    audit_url = f"{base_url.rstrip('/')}/api/audit?limit=5"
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
    for event in events[:5]:
        print(f"  - [{event.get('type')}] trace={event.get('traceId')} | {event.get('summary')}")


def main() -> int:
    base_url = os.getenv("FEDERIS_BASE_URL", "http://localhost:4000").rstrip("/")
    api_key = os.getenv("FEDERIS_API_KEY", "local-demo-key")
    model = os.getenv("FEDERIS_MODEL", "federis-secure-mini")
    user_id = os.getenv("FEDERIS_USER_ID", "admin-fc28dc13")
    audit_token = os.getenv("FEDERIS_AUDIT_TOKEN")

    llm = ChatOpenAI(
        base_url=f"{base_url}/v1",
        api_key=api_key,
        model=model,
        timeout=REQUEST_TIMEOUT_SECONDS,
        max_retries=1,
        default_headers={"x-federis-user-id": user_id},
        model_kwargs={"user": user_id},
    )

    messages = [
        SystemMessage(content="You are a compliance advisor summarizing enterprise AI controls."),
        HumanMessage(
            content=(
                "List three safeguards Federis enforces before sending prompts to a model. "
                "Synthetic reporter email: reviewer@example.invalid."
            )
        ),
    ]

    try:
        response = llm.invoke(messages)
    except Exception as exc:  # noqa: BLE001 - surface actionable connectivity/governance errors
        print(
            f"LangChain invocation via Federis at {base_url} failed: {exc}",
            file=sys.stderr,
        )
        return 1

    print("--- Federis Governed LangChain Response ---")
    print(response.content)
    if response.response_metadata:
        print(f"\nResponse metadata: {json.dumps(response.response_metadata, default=str)}")

    fetch_latest_audit_summary(base_url, user_id, audit_token)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
