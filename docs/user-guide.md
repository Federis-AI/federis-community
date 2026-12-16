# Federis AI User Guide

For people who ask questions in the chat workspace, and for administrators who run the admin console. To install Federis AI, see the [installation guide](installation-guide.md).

## 1. What Federis AI does

Federis AI is a governed AI workspace, not an open chat tool. Before a model answers, every request passes the same checks:

1. **Who you are:** your role, clearance and the models you may use.
2. **What you ask:** sensitive data is masked and prompt-injection attempts are refused.
3. **Where data may go:** sovereignty rules decide which regions and sources are searched.
4. **Whether the answer is grounded:** answers are checked against the retrieved documents.
5. **What happened:** every step is recorded in a tamper-evident audit ledger.

So a request can be answered, answered with limits, refused or denied, and each outcome is recorded.

## 2. The chat workspace

Open the chat workspace at the address your administrator gives you (<http://localhost:5175> on a local install). It is also built into the admin console as **AI Assistant**.

### Ask a question

1. Start a new conversation and pick a model. You see only the models you are allowed to use.
2. Ask a specific question tied to your organization's documents. For example, with the demo data: `Summarize UPI fraud controls without exposing customer account numbers.`
3. Read the answer and its sources before you act on it.

### Read an answer

Under each answer:

- **Governed sources:** the documents the answer used, with classification and relevance. Check them before you rely on the answer.
- **Governance details:** expand the status line to see:

  | Field | Meaning |
  |---|---|
  | Policy | The policy decision: `ALLOW`, `ALLOW_WITH_CONSTRAINTS` or `DENY` |
  | Guardrail | Whether input or output was masked, changed or refused |
  | Model | The model that answered |
  | Evidence | How well the retrieved documents support the answer |
  | Confidence | How confident the grounding check is |
  | Audit trail | How many sealed audit events the request produced |
  | Request | The request id; give it to an administrator when you report a problem |

- **PII notice:** shown when personal data in your question was masked before it reached the model.
- **AI disclosure:** shown when your organization requires answers to be labelled as AI-generated.

### Work with conversations

- Search, pin, rename, archive, restore, export (JSON) and delete conversations from the sidebar.
- Edit and resend a question, regenerate an answer, stop an answer, copy it, and mark it helpful or not helpful.
- When the deployment has the multimodal gateway: attach documents, images or audio; record voice; have answers read aloud; search public web sources; generate images. Attachments are checked and classified before the model sees them.

Conversations are kept on the server for your tenant and user only. Your administrator sets how long they are retained.

## 3. What each outcome means

| Status | What happened | What to do |
|---|---|---|
| **Governed response** (`ANSWERED`) | Policy, sovereignty and guardrails allowed the request and the answer is grounded. | Check the sources. |
| Answered with `ALLOW_WITH_CONSTRAINTS` | Answered within a narrower scope: some sources excluded, a lower classification ceiling, or a restricted model. | Treat the limits as part of the answer. |
| **`REFUSED`** | The request was allowed, but the system would not answer: the evidence was too thin, or the output was unsafe. | Ask a narrower question in the words of the source documents. |
| **`DENIED`** | Blocked before retrieval or inference: role or clearance, classification ceiling, cross-border rule, a model you may not use, or a prompt-injection attempt. | Check that you picked the right model. If you should have access, ask an administrator with the request id. |
| **`HELD_FOR_REVIEW`** | The answer waits for a human reviewer before release. | Wait for the review, or contact the reviewer. |

A refusal or denial is the system working as intended, not an error. Report it only if you are sure the evidence exists and you should be able to see it.

## 4. The admin console

Open the admin console at <http://localhost:5174> on a local install. Its menu depends on your role, and labels differ slightly between roles. The Community Edition includes these pages:

| Page | Use it to |
|---|---|
| Dashboard | See platform health, usage and alerts |
| AI Assistant | Use the governed chat workspace inside the console |
| Inference Providers | Configure inference gateways and model runtimes |
| Model Catalog & Deploy | Govern which models exist and who may use them (one card per model, with suspend or reactivate, kill switch, lifecycle proof, decommissioning and purge), and deploy them to vLLM or Triton |
| Embeddings | Configure embedding services and routing |
| Knowledge Base | Register document sources and run ingestion |
| Policies (or Guardrails) | Manage access and safety policies |
| Guardrails Rules | Write, test and enforce custom guardrail rules |
| Rego Debugger | Evaluate OPA Rego policies interactively |
| Policy Simulation | Run a policy against many request contexts at once |
| Sovereignty | Set data residency and geofencing |
| Tenant Isolation | Check multi-tenant isolation and row-level security |
| Audit Log | Read and export the hash-chained audit ledger |
| Users & Roles | Provision users, assign roles and issue API keys |
| Token Usage | Review token use per user and department, and set quota overrides |
| System Status | Check component health and uptime |
| Settings | Change platform-wide configuration |

The navigation also lists Enterprise Edition pages, such as MRMF Governance, AI Studio, Agent Studio, Cloud Fabric, backup and disaster recovery, and compliance reporting, marked with an **EE** badge. They are not included in the Community Edition: opening one shows a page that says so. See [Enterprise Edition (not included)](../README.md#enterprise-edition-not-included).

## 5. Applications and SDKs

Applications use the OpenAI-compatible API (`/v1/models`, `/v1/chat/completions`, `/v1/embeddings`) and go through the same checks as the chat workspace. They need:

- a Federis API key with the right scopes (`model:invoke`, `query:run`, `embedding:create`), issued under **Users & Roles**, or a Keycloak bearer token;
- a model id from `/v1/models`;
- the acting user in `user` or the `x-federis-user-id` header, for API-key calls.

Streaming (`stream: true`) is supported. See the [API reference](api-reference.md) and the [SDK examples](../examples/README.md).

## 6. When to contact your administrator

- Sign-in fails repeatedly.
- A model or source you need is missing, though your role should include it.
- Answers time out or degrade repeatedly.
- You think a policy or sovereignty rule is wrong.

Always include the request id from the answer's governance details.
