# Contributing to Federis AI

Thank you for helping build **Federis AI** — the open-core sovereign AI control plane stewarded by **AI Arsenal Private Limited**.

We welcome bug fixes, documentation improvements, OPA policy packs, retrieval/guardrail/inference adapters, and tests from the community.

---

## 1. Code of Conduct

All participants agree to uphold our [Code of Conduct](CODE_OF_CONDUCT.md) across GitHub issues, pull requests, discussions, and community channels.

---

## 2. Licensing & Developer Certificate of Origin

Everything in this repository is licensed under the **Apache License, Version 2.0** ([LICENSE](LICENSE)). Contributions are accepted under the same license and require **only a Developer Certificate of Origin (DCO) sign-off** (`-s` flag), no CLA:

```bash
git commit -s -m "feat(adapter): add ollama inference provider"
```

This appends:
```text
Signed-off-by: Your Name <your.email@example.com>
```

By signing off, you certify under the DCO ([developercertificate.org](https://developercertificate.org/)) that you have the right to submit the work under `Apache-2.0`.

CI checks every commit in a pull request: the sign-off email must match the commit's author email. To sign off commits you already made:

```bash
git rebase --signoff origin/main
git push --force-with-lease
```

The commercially licensed Enterprise Edition is a separate product and is not developed in this repository (see [Enterprise Edition (not included)](README.md#enterprise-edition-not-included)). Its pages appear in the Admin Console as locked placeholders; contributions here should not add Enterprise features behind them.

---

## 3. Architectural Boundaries

Federis is a control plane: external services (search, inference, identity, policy) run separately and are reached through adapter interfaces. Add an adapter rather than importing a provider SDK into core code; see [docs/writing-an-adapter.md](docs/writing-an-adapter.md).

---

## 4. Local Setup & Verification

Requires **Node.js 22 or 24+** and **`pnpm@10.13.1`**:

```bash
git clone https://github.com/Federis-AI/federis-community.git
cd federis-community
pnpm install
cp .env.example .env
pnpm db:migrate   # needs PostgreSQL on localhost:5432, see the installation guide
pnpm dev
```

For `.env` setup and the Docker path, see [docs/installation-guide.md](docs/installation-guide.md).

Or launch directly in GitHub Codespaces / VS Code Dev Containers using [`.devcontainer/devcontainer.json`](.devcontainer/devcontainer.json) (preconfigured for Node 22 and `pnpm@10.13.1`).

Before opening a pull request, verify the quality and license gates pass locally:

```bash
pnpm check          # lint + typecheck + vitest + build
pnpm license:check  # confirm zero GPL/AGPL/SSPL prod dependencies
pnpm docs:check     # when you change Markdown: relative links and Mermaid diagrams
```

### How a pull request gets merged

1. Fork the repository, push a branch to your fork and open a pull request against `main`.
2. Every CI check passes, on a branch that is up to date with `main`.
3. The code owner ([`.github/CODEOWNERS`](.github/CODEOWNERS)) approves the latest push; for the code owner's own pull requests, another collaborator with write access does. A new push needs a new approval.
4. Every review conversation is resolved.
5. A maintainer merges by squash or rebase; `main` keeps a linear history.

---

## 5. Finding Your First Contribution

- Look for issues labeled [`good first issue`](https://github.com/Federis-AI/federis-community/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) or [`help wanted`](https://github.com/Federis-AI/federis-community/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22).
- Proposing a new inference, guardrail, retrieval, or policy adapter? Read [docs/writing-an-adapter.md](docs/writing-an-adapter.md) and open a discussion or use the **Adapter Proposal** issue template first so maintainers can align on domain port contracts in `apps/api/src/domain/ports.ts` and `packages/contracts`.
- Try the SDK integration quickstarts in [`examples/`](examples/README.md) to test end-to-end `/v1/chat/completions` and audit-chain flows locally.
