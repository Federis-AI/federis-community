# MCP Tool Governance Example

Zero-dependency Model Context Protocol (MCP) stdio JSON-RPC 2.0 server exposing a `governed_complete` tool backed by Federis AI's `/v1/chat/completions` endpoint with `x-federis-trace-id` and `x-federis-request-id` propagation.

## Run as an MCP stdio Server

```bash
node server.mjs
```

Configure in an MCP client (e.g., Claude Desktop / Cursor):

```json
{
  "mcpServers": {
    "federis-governance": {
      "command": "node",
      "args": ["examples/mcp-governance/server.mjs"],
      "env": {
        "FEDERIS_BASE_URL": "http://localhost:4000",
        "FEDERIS_API_KEY": "local-demo-key",
        "FEDERIS_MODEL": "federis-secure-mini"
      }
    }
  }
}
```

## One-Shot CLI Test

```bash
node server.mjs --once "Summarize MCP tool governance in one sentence."
```
