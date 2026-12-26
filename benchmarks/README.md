# Federis AI Benchmarks

Reproducible latency and throughput benchmark scripts for measuring Federis's governance pipeline overhead.

## Quick Run

Against a running Federis API (`http://localhost:4000`):

```bash
# Measure /health/ready baseline (100 requests, concurrency 10, 5 warmup)
node benchmarks/latency-overhead.mjs --url http://localhost:4000/health/ready --requests 100 --concurrency 10

# Measure full 9-step governance pipeline (/v1/chat/completions with synthetic PII)
node benchmarks/latency-overhead.mjs --preset governed-chat --requests 50 --concurrency 5

# Save JSON report
node benchmarks/latency-overhead.mjs --preset governed-chat --requests 100 --concurrency 10 --json benchmarks/latest.json
```

## Options

- `--url <url>`, `--method GET|POST`, `--body <json-or-@file>`
- `--bearer <token>`, `--user-id <id>`
- `--requests <n>`, `--concurrency <n>`, `--warmup <n>`, `--timeout-ms <ms>`
- `--preset governed-chat`, `--json <path>`
