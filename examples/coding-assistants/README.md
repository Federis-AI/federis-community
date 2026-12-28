# Coding Assistants (Continue.dev, Cursor, Cline)

Point IDE coding assistants at Federis AI so all developer prompts pass through your organization's PII masking, policy, and audit controls.

## Continue.dev (`~/.continue/config.json`)

```json
{
  "models": [
    {
      "title": "Federis Governed Model",
      "provider": "openai",
      "model": "federis-secure-mini",
      "apiBase": "http://localhost:4000/v1",
      "apiKey": "YOUR_FEDERIS_API_KEY"
    }
  ]
}
```

> Replace `federis-secure-mini` with any model registered as `ACTIVE` in the Federis Admin Console (for example, `llama3.2:3b` after registering your local Ollama endpoint).

## Cursor / Cline

1. Open **Settings → Models → OpenAI API Key**.
2. Set **Override OpenAI Base URL** to `http://localhost:4000/v1` (or your Federis ingress URL).
3. Set your **Developer API Key** issued from the Federis Admin Console.

## Claude Code / OpenAI-Compatible CLI Proxies

```bash
export OPENAI_BASE_URL="http://localhost:4000/v1"
export OPENAI_API_KEY="YOUR_FEDERIS_API_KEY"
```
