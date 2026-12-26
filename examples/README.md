# Federis AI SDK Examples

Drop-in examples showing how standard **OpenAI** and **LangChain** clients talk to Federis AI's governed `/v1/*` OpenAI-compatible ingress without bypassing policy evaluation, sovereignty routing, PII masking guardrails, or the hash-chained audit ledger.

## Prerequisites

Start the local **Apache-2.0 Community Edition** stack in another terminal:

```bash
docker compose up --build
```

Wait until `GET http://localhost:4000/health/ready` returns `200`. To run from source instead, see the [installation guide](../docs/installation-guide.md#3-run-from-source).

## Environment Variables

All examples work out of the box against `local-demo` (`docker compose up`) with zero secrets:

| Variable | Default | Description |
| --- | --- | --- |
| `FEDERIS_BASE_URL` | `http://localhost:4000` | Base URL of the Federis Control-Plane API |
| `FEDERIS_API_KEY` | `local-demo-key` | Use a `federis_developer_*` key in authenticated profiles |
| `FEDERIS_MODEL` | `federis-secure-mini` | Approved model ID from the Federis catalog |
| `FEDERIS_USER_ID` | `admin-fc28dc13` | Synthetic directory user ID (`local-demo` mode), also sent on `/api/audit` so it lists that user's tenant |
| `FEDERIS_AUDIT_TOKEN` | _(unset)_ | Optional bearer token (`AUDITOR` / `PLATFORM_ADMIN`) for `/api/audit` in Keycloak mode |

## Quickstarts

### 1. OpenAI Python SDK (`openai`)

```bash
pip install openai
python3 examples/openai-python/quickstart.py
```

### 2. OpenAI Node / TypeScript SDK (`openai`)

Requires **Node.js 22+** (`fetch` and `AbortSignal.timeout` built in):

```bash
npm install --no-save openai
node examples/openai-typescript/quickstart.mjs
```

### 3. LangChain (`langchain-openai`)

```bash
pip install langchain-openai
python3 examples/langchain-python/quickstart.py
```

### 4. Vercel AI SDK (`ai` + `@ai-sdk/openai`)

```bash
cd examples/vercel-ai-sdk && npm install && node quickstart.mjs
```

### 5. LangGraph Python (`langgraph` + `langchain-openai`)

```bash
pip install -r examples/langgraph-python/requirements.txt
python3 examples/langgraph-python/quickstart.py
```

### 6. IDE Coding Assistants (Continue.dev, Cursor, Cline)

See [coding-assistants/README.md](coding-assistants/README.md) to route IDE prompts through Federis `/v1`.

### 7. Custom Python Guardrail Adapter (`fastapi`)

See [python-guardrail-adapter/README.md](python-guardrail-adapter/README.md) for a pluggable FastAPI PII & prompt-injection adapter.

### 8. LlamaIndex Python (`llama-index-llms-openai`)

```bash
pip install -r examples/llamaindex-python/requirements.txt
python3 examples/llamaindex-python/quickstart.py
```

### 9. CrewAI Python (`crewai`)

```bash
pip install -r examples/crewai-python/requirements.txt
python3 examples/crewai-python/quickstart.py
```

### 10. MCP Tool Governance (`mcp-governance`)

See [mcp-governance/README.md](mcp-governance/README.md) for routing MCP tool calls through Federis `/v1`.

> Note: Lockfiles are intentionally omitted from `examples/` so you can test against your preferred Python virtual environment or Node package manager.

## What to Observe

1. **Trace correlation headers**: `/v1/chat/completions` returns `x-federis-trace-id` and `x-federis-request-id` on every HTTP response.
2. **Pre-prompt PII protection**: Sending synthetic PII (for example, a placeholder email or phone number) routes through Federis pre-guardrails and token masking before reaching inference.
3. **Cryptographic audit verification**: Querying `GET /api/audit?traceId=<trace_id>` returns `verification.verified: true`, `verification.eventCount`, and the current SHA-256 `chainHeadHash` covering policy, sovereignty, guardrail, and inference events.
