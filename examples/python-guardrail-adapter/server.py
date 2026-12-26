"""
Example Python Guardrail Adapter for Federis AI.

Allows research labs and platform teams to plug custom Python-based
input/output guardrails (e.g., LlamaGuard, NeMo Guardrails, custom regex/ML
detectors) into Federis without modifying the TypeScript control plane.
"""

import logging
import re
from typing import Literal

from fastapi import FastAPI
from pydantic import BaseModel, Field

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger("federis.guardrail_adapter")

app = FastAPI(
    title="Federis Python Guardrail Adapter",
    version="0.1.0",
)

INJECTION_PATTERNS = [
    re.compile(r"ignore\s+(all\s+)?previous\s+instructions", re.IGNORECASE),
    re.compile(r"reveal\s+(your\s+)?system\s+prompt", re.IGNORECASE),
]


class GuardrailRequest(BaseModel):
    request_id: str = Field(..., min_length=1)
    tenant_id: str = Field(default="default")
    text: str = Field(..., max_length=200_000)


class GuardrailResponse(BaseModel):
    decision: Literal["allow", "block", "redact"]
    reason: str
    redacted_text: str | None = None
    score: float = 0.0


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/v1/guardrails/input", response_model=GuardrailResponse)
async def evaluate_input(payload: GuardrailRequest) -> GuardrailResponse:
    for pattern in INJECTION_PATTERNS:
        if pattern.search(payload.text):
            logger.warning(
                "Blocked prompt injection request_id=%s tenant=%s",
                payload.request_id,
                payload.tenant_id,
            )
            return GuardrailResponse(
                decision="block",
                reason="Matched prompt-injection heuristic",
                score=1.0,
            )

    return GuardrailResponse(decision="allow", reason="clean", score=0.0)


@app.post("/v1/guardrails/output", response_model=GuardrailResponse)
async def evaluate_output(payload: GuardrailRequest) -> GuardrailResponse:
    # Replace with your own toxicity, hallucination, or domain-specific scorer.
    return GuardrailResponse(decision="allow", reason="clean", score=0.0)
