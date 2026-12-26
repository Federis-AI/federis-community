# Benchmark Methodology & Baseline Disclosure

To compare Federis's control-plane overhead fairly against LLM inference time:

1. **Isolate Control-Plane Overhead:** Run `latency-overhead.mjs` against `/health/ready` (Fastify + Postgres baseline) and against `/v1/chat/completions` (`--preset governed-chat`) with a deterministic local mock or fast local model (`llama3.2:3b`).
2. **Report Hardware & Profile:** Always disclose CPU/RAM, Postgres/Redis topology, `FEDERIS_DEPLOYMENT_PROFILE`, and whether OPA/Presidio are enabled.
3. **Run the Full Suite:**

```bash
node benchmarks/run-all.mjs --out benchmarks/report.md
```
