# Python Guardrail Adapter Example

FastAPI service demonstrating how research labs and AI safety teams can plug custom Python detectors (e.g., LlamaGuard, custom PyTorch/HuggingFace classifiers, or domain-specific rules) into Federis AI's `HttpExternalGuardrailProvider`.

## Features

- **Federis Control-Plane Endpoint (`POST /v1/guardrails/evaluate`)**: Implements Federis's `PRE_PROCESSING` (`PreGuardrailResult`) and `POST_PROCESSING` (`GuardrailDecision`) HTTP guardrail contract directly.
- **Standalone Test Endpoints (`POST /v1/guardrails/input`, `POST /v1/guardrails/output`)**: Direct inspection endpoints for unit tests and `benchmarks/safety-eval.mjs --adapter-url`.
- **Deterministic PII Masking & Injection Detection**: Prompt-injection scoring (`BLOCK_THRESHOLD`, default `0.8`), single-pass PII masking (`SSN`, `EMAIL`, `PHONE`, `IP_ADDRESS`, Luhn-validated `CREDIT_CARD`), and output secret redaction (`PRIVATE_KEY`, `API_KEY`, `SSN`).
- **Pluggable `BaseScorer` Protocol**: Swap `HeuristicInjectionScorer` in `server.py` with your own PyTorch/HuggingFace model.
- **Auth & Metrics**: Optional bearer auth via `GUARDRAIL_AUTH_TOKEN` (`hmac.compare_digest`) and Prometheus counters at `GET /metrics`.

## Wire into Federis API

```bash
export FEDERIS_GUARDRAILS_PROVIDER_MODE=http
export FEDERIS_GUARDRAILS_ENDPOINT=http://localhost:8095/v1/guardrails/evaluate
export FEDERIS_GUARDRAILS_API_KEY=your-shared-secret
```

## Run & Test Locally

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pytest
GUARDRAIL_AUTH_TOKEN=your-shared-secret uvicorn server:app --host 0.0.0.0 --port 8095
```

## Run with Docker

```bash
docker build -t federis-python-guardrail .
docker run --rm -p 8095:8095 -e BLOCK_THRESHOLD=0.8 -e GUARDRAIL_AUTH_TOKEN=your-shared-secret federis-python-guardrail
```
