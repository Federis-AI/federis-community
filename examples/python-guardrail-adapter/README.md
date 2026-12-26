# Python Guardrail Adapter Example

Production-ready FastAPI service demonstrating how research labs and AI safety teams can plug custom Python detectors (e.g., LlamaGuard, custom PyTorch/HuggingFace classifiers, or domain-specific rules) into Federis AI.

## Features

- **Input Guardrail (`POST /v1/guardrails/input`)**: Prompt-injection & jailbreak detection (`BLOCK_THRESHOLD`, default `0.8`) plus reversible PII masking (`SSN`, `EMAIL`, `PHONE`, `CREDIT_CARD`, `IP_ADDRESS`) with `entities` metadata.
- **Output Guardrail (`POST /v1/guardrails/output`)**: Scans model responses for leaked secrets (`PRIVATE_KEY`, `API_KEY`, `SSN`).
- **Pluggable `BaseScorer` Protocol**: Swap `HeuristicInjectionScorer` in `server.py` with your own PyTorch/HuggingFace model.
- **Auth & Metrics**: Optional bearer auth via `GUARDRAIL_AUTH_TOKEN` (`hmac.compare_digest`) and Prometheus counters at `GET /metrics`.

## Run & Test Locally

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pytest
uvicorn server:app --host 0.0.0.0 --port 8095
```

## Run with Docker

```bash
docker build -t federis-python-guardrail .
docker run --rm -p 8095:8095 -e BLOCK_THRESHOLD=0.8 federis-python-guardrail
```
