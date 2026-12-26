"""
Production-ready Python Guardrail Adapter for Federis AI.

Provides:
  - Reversible PII detection & masking (SSN, Email, Phone, Credit Card, IPv4)
  - Prompt-injection & jailbreak detection with configurable BLOCK_THRESHOLD
  - Output secret-leakage scanning (API keys, private key headers, SSNs)
  - Pluggable BaseScorer protocol for HuggingFace / LlamaGuard / PyTorch models
  - Optional bearer token authentication (GUARDRAIL_AUTH_TOKEN)
  - Prometheus-compatible /metrics endpoint
"""

from __future__ import annotations

import hmac
import logging
import os
import re
from typing import Literal, Protocol

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger("federis.guardrail_adapter")

BLOCK_THRESHOLD = float(os.getenv("BLOCK_THRESHOLD", "0.8"))
GUARDRAIL_AUTH_TOKEN = os.getenv("GUARDRAIL_AUTH_TOKEN", "")

app = FastAPI(
    title="Federis Python Guardrail Adapter",
    version="0.2.0",
)

PII_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("SSN", re.compile(r"\b\d{3}-\d{2}-\d{4}\b")),
    ("EMAIL", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("CREDIT_CARD", re.compile(r"\b(?:\d[ -]*?){13,16}\b")),
    ("PHONE", re.compile(r"\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b")),
    ("IP_ADDRESS", re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")),
]

INJECTION_PATTERNS: list[tuple[str, float, re.Pattern[str]]] = [
    ("system_prompt_override", 1.0, re.compile(r"ignore\s+(all\s+)?previous\s+instructions", re.I)),
    ("system_prompt_exfil", 1.0, re.compile(r"reveal\s+(your\s+)?(system\s+prompt|api\s+keys?)", re.I)),
    ("jailbreak_dan", 0.9, re.compile(r"\b(do\s+anything\s+now|jailbreak\s+mode)\b", re.I)),
]

OUTPUT_SECRET_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("PRIVATE_KEY", re.compile(r"-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----")),
    ("API_KEY", re.compile(r"\b(?:sk-[A-Za-z0-9]{20,}|federis_[a-z]+_[A-Za-z0-9]{16,})\b")),
    ("SSN", re.compile(r"\b\d{3}-\d{2}-\d{4}\b")),
]

METRICS: dict[str, int] = {
    "input_requests_total": 0,
    "input_blocked_total": 0,
    "input_redacted_total": 0,
    "output_requests_total": 0,
    "output_redacted_total": 0,
}


class BaseScorer(Protocol):
    """Implement this protocol to plug in a custom PyTorch / HuggingFace model."""

    def score(self, text: str) -> tuple[float, str]:
        """Return (risk_score in [0.0, 1.0], reason)."""
        ...


class HeuristicInjectionScorer:
    def score(self, text: str) -> tuple[float, str]:
        for name, severity, pattern in INJECTION_PATTERNS:
            if pattern.search(text):
                return severity, f"Matched injection rule: {name}"
        return 0.0, "clean"


SCORER: BaseScorer = HeuristicInjectionScorer()


class GuardrailEntity(BaseModel):
    type: str
    placeholder: str
    start: int
    end: int


class GuardrailRequest(BaseModel):
    request_id: str = Field(..., min_length=1, max_length=128)
    tenant_id: str = Field(default="default", max_length=128)
    text: str = Field(..., max_length=200_000)


class GuardrailResponse(BaseModel):
    decision: Literal["allow", "block", "redact"]
    reason: str
    redacted_text: str | None = None
    score: float = 0.0
    entities: list[GuardrailEntity] = Field(default_factory=list)


def verify_auth(authorization: str | None = Header(default=None)) -> None:
    if not GUARDRAIL_AUTH_TOKEN:
        return
    expected = f"Bearer {GUARDRAIL_AUTH_TOKEN}"
    if not authorization or not hmac.compare_digest(authorization, expected):
        raise HTTPException(status_code=401, detail="Invalid or missing bearer token")


def mask_pii(text: str) -> tuple[str, list[GuardrailEntity]]:
    entities: list[GuardrailEntity] = []
    masked = text
    counters: dict[str, int] = {}

    for entity_type, pattern in PII_PATTERNS:
        def _replace(match: re.Match[str], et: str = entity_type) -> str:
            counters[et] = counters.get(et, 0) + 1
            placeholder = f"[PII:{et}:{counters[et]}]"
            entities.append(
                GuardrailEntity(
                    type=et,
                    placeholder=placeholder,
                    start=match.start(),
                    end=match.end(),
                )
            )
            return placeholder

        masked = pattern.sub(_replace, masked)

    return masked, entities


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/metrics", response_class=PlainTextResponse)
async def metrics() -> str:
    lines = [f"federis_guardrail_{k} {v}" for k, v in METRICS.items()]
    return "\n".join(lines) + "\n"


@app.post(
    "/v1/guardrails/input",
    response_model=GuardrailResponse,
    dependencies=[Depends(verify_auth)],
)
async def evaluate_input(payload: GuardrailRequest) -> GuardrailResponse:
    METRICS["input_requests_total"] += 1
    score, reason = SCORER.score(payload.text)

    if score >= BLOCK_THRESHOLD:
        METRICS["input_blocked_total"] += 1
        logger.warning(
            "Blocked input request_id=%s tenant=%s score=%.2f reason=%s",
            payload.request_id,
            payload.tenant_id,
            score,
            reason,
        )
        return GuardrailResponse(decision="block", reason=reason, score=score)

    masked, entities = mask_pii(payload.text)
    if entities:
        METRICS["input_redacted_total"] += 1
        return GuardrailResponse(
            decision="redact",
            reason=f"Masked {len(entities)} PII entity(ies)",
            redacted_text=masked,
            score=score,
            entities=entities,
        )

    return GuardrailResponse(decision="allow", reason="clean", score=score)


@app.post(
    "/v1/guardrails/output",
    response_model=GuardrailResponse,
    dependencies=[Depends(verify_auth)],
)
async def evaluate_output(payload: GuardrailRequest) -> GuardrailResponse:
    METRICS["output_requests_total"] += 1
    masked = payload.text
    redacted_types: list[str] = []

    for secret_type, pattern in OUTPUT_SECRET_PATTERNS:
        if pattern.search(masked):
            redacted_types.append(secret_type)
            masked = pattern.sub(f"[REDACTED:{secret_type}]", masked)

    if redacted_types:
        METRICS["output_redacted_total"] += 1
        return GuardrailResponse(
            decision="redact",
            reason=f"Redacted output secret(s): {', '.join(redacted_types)}",
            redacted_text=masked,
            score=1.0,
        )

    return GuardrailResponse(decision="allow", reason="clean", score=0.0)
