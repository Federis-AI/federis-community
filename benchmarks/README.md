# Federis AI Benchmarks

Reproducible latency and throughput benchmark scripts for measuring Federis's governance pipeline overhead.

## Quick Run

Against a running Federis API (`http://localhost:4000`):

```bash
# Measure /health/ready baseline (100 requests, concurrency 10)
node benchmarks/latency-overhead.mjs --url http://localhost:4000/health/ready --requests 100 --concurrency 10

# Save JSON report
node benchmarks/latency-overhead.mjs --url http://localhost:4000/health/ready --requests 200 --concurrency 20 --json benchmarks/latest.json
```

## Interpreting Results

- Compare `/health/ready` (Fastify + Postgres baseline) against `/v1/chat/completions` (full 9-step governance pipeline: auth, guardrails, policy, sovereignty, budget, audit) to isolate control-plane overhead.
