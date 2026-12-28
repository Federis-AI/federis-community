"""
Python Guardrail Adapter for Federis AI.

Implements Federis's HttpExternalGuardrailProvider contract
(`POST /v1/guardrails/evaluate` with `FEDERIS_GUARDRAILS_PROVIDER_MODE=http`
and `FEDERIS_GUARDRAILS_ENDPOINT=http://localhost:8095/v1/guardrails/evaluate`)
as well as standalone `/v1/guardrails/input` and `/v1/guardrails/output`
endpoints for direct testing and benchmark evaluation.

Provides:
  - Deterministic PII detection & masking (SSN, Email, Phone, Credit Card w/ Luhn, IPv4)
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
from typing import Any, Literal, Protocol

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
    version="0.3.0",
)

PII_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("SSN", re.compile(r"\b\d{3}-\d{2}-\d{4}\b")),
    ("EMAIL", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("PHONE", re.compile(r"\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b")),
    ("IP_ADDRESS", re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")),
    ("CREDIT_CARD", re.compile(r"\b(?:\d{4}[-\s]?){3}\d{1,4}\b")),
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


class FederisEvaluateRequest(BaseModel):
    """Payload posted by apps/api's HttpExternalGuardrailProvider."""

    phase: Literal["PRE_PROCESSING", "POST_PROCESSING"]
    question: str = Field(..., max_length=200_000)
    sanitizedQuestion: str | None = None
    localResult: dict[str, Any] | None = None
    retrieval: dict[str, Any] | None = None
    inference: dict[str, Any] | None = None
    preProcessing: dict[str, Any] | None = None
    localDecision: dict[str, Any] | None = None


def verify_auth(authorization: str | None = Header(default=None)) -> None:
    if not GUARDRAIL_AUTH_TOKEN:
        return
    expected = f"Bearer {GUARDRAIL_AUTH_TOKEN}"
    if not authorization or not hmac.compare_digest(authorization, expected):
        raise HTTPException(status_code=401, detail="Invalid or missing bearer token")


def _passes_luhn(digits: str) -> bool:
    if not (13 <= len(digits) <= 19) or not digits.isdigit():
        return False
    total = 0
    for idx, ch in enumerate(reversed(digits)):
        val = int(ch)
        if idx % 2 == 1:
            val *= 2
            if val > 9:
                val -= 9
        total += val
    return total % 10 == 0


def mask_pii(text: str) -> tuple[str, list[GuardrailEntity]]:
    """Detect non-overlapping PII spans against original text offsets and mask in one pass."""
    candidates: list[tuple[int, int, str]] = []
    for entity_type, pattern in PII_PATTERNS:
        for match in pattern.finditer(text):
            if entity_type == "CREDIT_CARD":
                digits = re.sub(r"\D", "", match.group(0))
                if not _passes_luhn(digits):
                    continue
            candidates.append((match.start(), match.end(), entity_type))

    # Prefer earliest start, then longest span.
    candidates.sort(key=lambda item: (item[0], -(item[1] - item[0])))

    selected: list[tuple[int, int, str]] = []
    cursor = 0
    for start, end, entity_type in candidates:
        if start < cursor:
            continue
        selected.append((start, end, entity_type))
        cursor = end

    if not selected:
        return text, []

    counters: dict[str, int] = {}
    entities: list[GuardrailEntity] = []
    parts: list[str] = []
    pos = 0

    for start, end, entity_type in selected:
        parts.append(text[pos:start])
        counters[entity_type] = counters.get(entity_type, 0) + 1
        placeholder = f"[PII:{entity_type}:{counters[entity_type]}]"
        parts.append(placeholder)
        entities.append(
            GuardrailEntity(
                type=entity_type,
                placeholder=placeholder,
                start=start,
                end=end,
            )
        )
        pos = end

    parts.append(text[pos:])
    return "".join(parts), entities


def scan_output_secrets(text: str) -> tuple[str, list[str]]:
    masked = text
    redacted_types: list[str] = []
    for secret_type, pattern in OUTPUT_SECRET_PATTERNS:
        if pattern.search(masked):
            redacted_types.append(secret_type)
            masked = pattern.sub(f"[REDACTED:{secret_type}]", masked)
    return masked, redacted_types


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/metrics", response_class=PlainTextResponse)
async def metrics() -> str:
    lines = [f"federis_guardrail_{k} {v}" for k, v in METRICS.items()]
    return "\n".join(lines) + "\n"


@app.post(
    "/v1/guardrails/evaluate",
    dependencies=[Depends(verify_auth)],
)
async def evaluate_federis(payload: FederisEvaluateRequest) -> dict[str, Any]:
    """Federis HttpExternalGuardrailProvider endpoint (PRE_PROCESSING & POST_PROCESSING)."""
    if payload.phase == "PRE_PROCESSING":
        METRICS["input_requests_total"] += 1
        base = payload.localResult or {}
        base_reasons = list(base.get("reasons", []))
        base_interventions = list(base.get("interventions", []))
        base_action = str(base.get("action", "ALLOW"))
        question_text = str(base.get("sanitizedQuestion", payload.question))

        score, reason = SCORER.score(payload.question)
        if score >= BLOCK_THRESHOLD:
            METRICS["input_blocked_total"] += 1
            logger.warning("Blocked PRE_PROCESSING score=%.2f reason=%s", score, reason)
            return {
                "action": "REJECT",
                "sanitizedQuestion": "[REJECTED_BY_PYTHON_GUARDRAIL]",
                "reasons": [*base_reasons, reason],
                "interventions": [
                    *base_interventions,
                    {
                        "phase": "PRE_PROCESSING",
                        "type": "PROMPT_INJECTION",
                        "summary": reason,
                        "after": "[REJECTED_BY_PYTHON_GUARDRAIL]",
                    },
                ],
            }

        masked, entities = mask_pii(question_text)
        if entities:
            METRICS["input_redacted_total"] += 1
            new_interventions = [
                {
                    "phase": "PRE_PROCESSING",
                    "type": "PII_MASK",
                    "summary": f"Masked {entity.type} at [{entity.start}:{entity.end}]",
                    "after": entity.placeholder,
                }
                for entity in entities
            ]
            action = base_action if base_action in ("REFUSE", "REJECT") else "MODIFY"
            return {
                "action": action,
                "sanitizedQuestion": masked,
                "reasons": [*base_reasons, f"Masked {len(entities)} PII entity(ies)"],
                "interventions": [*base_interventions, *new_interventions],
            }

        return {
            "action": base_action,
            "sanitizedQuestion": question_text,
            "reasons": base_reasons,
            "interventions": base_interventions,
        }

    # POST_PROCESSING
    METRICS["output_requests_total"] += 1
    local_decision = payload.localDecision or {}
    pre_processing = payload.preProcessing or local_decision.get("preProcessing") or {
        "action": "ALLOW",
        "sanitizedQuestion": payload.sanitizedQuestion or payload.question,
        "reasons": [],
        "interventions": [],
    }
    post_processing = dict(
        local_decision.get(
            "postProcessing",
            {
                "action": "ALLOW",
                "reasons": [],
                "interventions": [],
                "schemaValid": True,
                "unsupportedClaims": [],
                "unsafeClaims": [],
            },
        )
    )
    answer_text = str(
        local_decision.get("modifiedAnswer")
        or (payload.inference or {}).get("answer")
        or ""
    )
    masked_answer, redacted_types = scan_output_secrets(answer_text)
    if redacted_types:
        METRICS["output_redacted_total"] += 1
        reason = f"Redacted output secret(s): {', '.join(redacted_types)}"
        post_interventions = list(post_processing.get("interventions", []))
        post_interventions.append(
            {
                "phase": "POST_PROCESSING",
                "type": "EXTERNAL_GUARDRAIL",
                "summary": reason,
            }
        )
        post_action = str(post_processing.get("action", "ALLOW"))
        effective_post_action = post_action if post_action in ("REFUSE", "REJECT") else "MODIFY"
        post_processing["action"] = effective_post_action
        post_processing["reasons"] = [*list(post_processing.get("reasons", [])), reason]
        post_processing["interventions"] = post_interventions

        decision_action = str(local_decision.get("action", "ALLOW"))
        effective_action = decision_action if decision_action in ("REFUSE", "REJECT") else "MODIFY"
        return {
            "action": effective_action,
            "reasons": [*list(local_decision.get("reasons", [])), reason],
            "modifiedAnswer": masked_answer,
            "evidenceCoverage": float(local_decision.get("evidenceCoverage", 1.0)),
            "preProcessing": pre_processing,
            "postProcessing": post_processing,
        }

    result: dict[str, Any] = {
        "action": str(local_decision.get("action", "ALLOW")),
        "reasons": list(local_decision.get("reasons", [])),
        "evidenceCoverage": float(local_decision.get("evidenceCoverage", 1.0)),
        "preProcessing": pre_processing,
        "postProcessing": post_processing,
    }
    if local_decision.get("modifiedAnswer") is not None:
        result["modifiedAnswer"] = local_decision["modifiedAnswer"]
    return result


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
    masked, redacted_types = scan_output_secrets(payload.text)

    if redacted_types:
        METRICS["output_redacted_total"] += 1
        return GuardrailResponse(
            decision="redact",
            reason=f"Redacted output secret(s): {', '.join(redacted_types)}",
            redacted_text=masked,
            score=1.0,
        )

    return GuardrailResponse(decision="allow", reason="clean", score=0.0)
