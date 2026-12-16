# Third-Party Licenses and Notices

The repository root [LICENSE](LICENSE) and [NOTICE](NOTICE) govern first-party **Federis AI** source code by **AI Arsenal Private Limited**: every file in this repository is licensed under the [Apache License, Version 2.0](LICENSE).

Third-party software, libraries, container base images, models, and external service integrations remain subject to their respective upstream license terms and attribution requirements. No additional rights in third-party material are granted by the root license.

## Production Dependency Policy (Node/TypeScript Core)

Federis maintains a strict **GPL/LGPL/AGPL/SSPL-free** Node/TypeScript dependency boundary across every workspace, enforced in CI:

```bash
pnpm licenses list --prod
pnpm license:check
```

External model weights and separately deployed infrastructure services (vLLM, Triton, Ray, Ollama, OPA, Keycloak, PostgreSQL, Qdrant, Milvus, OpenSearch, Presidio) remain governed by their own upstream licenses; obtain and retain applicable terms before downloading or deploying them.
