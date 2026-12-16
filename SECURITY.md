# Security Policy: Federis AI

As a sovereign AI control plane engineered for regulated enterprise, financial, healthcare, and public-sector workloads, security and fail-closed guarantees are our highest priority. Security response is coordinated by **AI Arsenal Private Limited**.

---

## 1. Supported Versions

Security fixes are released on the latest minor release line on `main`. Please upgrade to the latest tagged release before reporting an issue if possible.

---

## 2. Reporting a Vulnerability

**Do not open public GitHub issues, pull requests, or discussions for security vulnerabilities.**

Please report vulnerabilities privately using either:

1. **GitHub Private Vulnerability Reporting** (`Security` tab -> `Report a vulnerability` on the public repository), or
2. Emailing **`security@federis.in`** (or via [https://federis.in/](https://federis.in/)).

Never include live credentials, customer records, or production keys in a report.

Include the following details where possible:
- Affected component or package (e.g., `apps/api`, `apps/inference-gateway`, `apps/admin`).
- Steps or minimal reproduction payload (using synthetic data).
- Potential impact on tenant isolation, OPA policy bypass, PII vault leakage, auth verification, or audit integrity.
- Suggested remediation or patch if available.

---

## 3. Response Targets

- **Acknowledgment:** Within 48 hours of receipt.
- **Triage & Assessment:** Within 5 business days.
- **Coordinated Disclosure:** We work with reporters to patch and publish security advisories responsibly prior to public disclosure.
