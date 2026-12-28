# Federis AI Benchmarks

Reproducible latency, throughput, and safety/PII catch-rate benchmark scripts for Federis AI. See [BASELINE.md](BASELINE.md) for methodology.

> **Rate limit note:** The default `docker-compose.yml` stack sets `FEDERIS_RATE_LIMIT_MAX=20` per minute on `/v1/chat/completions`. `run-all.mjs` defaults to 10 chat requests + 2 warmup + 6 safety cases (18 total) to stay within that budget; raise `FEDERIS_RATE_LIMIT_MAX` (e.g., `10000`) before running high-volume `latency-overhead.mjs` or `k6-load-test.js` runs.

## 0. Run All Benchmarks (`run-all.mjs`)

```bash
node benchmarks/run-all.mjs --out benchmarks/report.md
```

## 1. Latency & Throughput (`latency-overhead.mjs`)

```bash
# Baseline /health/ready
node benchmarks/latency-overhead.mjs --url http://localhost:4000/health/ready --requests 100 --concurrency 10

# Full 9-step governed /v1/chat/completions
node benchmarks/latency-overhead.mjs --preset governed-chat --requests 50 --concurrency 5 --json benchmarks/latest.json
```

## 2. Safety, PII & Injection Catch-Rate (`safety-eval.mjs`)

```bash
# Against Federis Control Plane
node benchmarks/safety-eval.mjs --url http://localhost:4000/v1/chat/completions

# Against the standalone Python Guardrail Adapter
node benchmarks/safety-eval.mjs --adapter-url http://localhost:8095/v1/guardrails/input
```

## 3. High-Concurrency k6 Load Test (`k6-load-test.js`)

```bash
k6 run benchmarks/k6-load-test.js
FEDERIS_K6_SCENARIO=governed-chat k6 run benchmarks/k6-load-test.js
```
