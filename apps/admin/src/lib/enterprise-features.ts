// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

// Console pages that belong to the commercially licensed Federis AI
// Enterprise Edition. Their code is not part of this repository: the console
// keeps them in its navigation and shows a locked page in their place, so
// users can see what the Enterprise Edition adds. No Enterprise logic or API
// call lives here, only the name and a short description of each page.

export interface EnterpriseFeature {
  name: string;
  summary: string;
}

export const ENTERPRISE_CONTACT_URL = "https://federis.in/";

export const ENTERPRISE_FEATURES: Readonly<Record<string, EnterpriseFeature>> = {
  "agent-studio-federis": { name: "Agent Studio", summary: "Build, run and govern multi-step agent workflows with durable execution, tool connectors and approvals." },
  "ai-studio": { name: "AI Studio", summary: "Notebooks, datasets and governed fine-tuning jobs that hand trained models to the model catalog." },
  analytics: { name: "Analytics", summary: "Usage, cost, billing and observability across tenants, models and departments." },
  "anomaly-detection": { name: "Anomaly Detection", summary: "Alerts on unusual usage, spend and access patterns." },
  "audit-integrity": { name: "Audit Integrity", summary: "Scheduled hash-chain re-verification, violation tracking and WORM archive checks." },
  "backup-dr": { name: "Backup & DR", summary: "Backups, restore drills and disaster-recovery evidence." },
  "board-security-dashboard": { name: "Board Report", summary: "Executive security KPIs for board reporting." },
  "breach-notification": { name: "Breach Register", summary: "Incident and breach reporting workflows for RBI, DPDP and GDPR deadlines." },
  "capacity-planning": { name: "Capacity Planning", summary: "30/60/90-day GPU and storage forecasts." },
  "change-management": { name: "Change Management", summary: "Change approvals, risk scoring and blackout windows." },
  "cicd-pipelines": { name: "CI/CD Pipelines", summary: "Build and deploy pipelines for platform components." },
  "ciso-readiness": { name: "CISO Readiness", summary: "Security and compliance evidence assembled from live platform state." },
  "cloud-fabric": { name: "Cloud Fabric", summary: "Physical hardware inventory and infrastructure reconciliation." },
  "compliance-controls": { name: "Compliance Controls", summary: "Control mapping and evidence for SOC 2, ISO 27001 and sector regulations." },
  "data-lineage": { name: "Data Lineage", summary: "Who accessed which data, when and why, across requests." },
  "department-management": { name: "Departments", summary: "Departments with their own token budgets and quotas." },
  "directory-integration": { name: "Directory Integration", summary: "LDAP, SCIM and enterprise SSO directory sync." },
  "environment-management": { name: "Environments", summary: "Dev, staging and production parity with promotion gates." },
  "evidence-quality": { name: "Evidence Quality", summary: "Quality scoring for the documents behind answers." },
  "exec-ops-report": { name: "Exec Ops Report", summary: "Monthly CIO report on SLAs, spend and usage." },
  "federated-learning": { name: "Federated Learning", summary: "Cross-silo model training without moving data." },
  "gitops-workflows": { name: "GitOps Workflows", summary: "Automated, reviewed infrastructure delivery." },
  "governed-actions": { name: "Action Firewall", summary: "Approve, contain and evidence the actions agents take." },
  "gpu-provisioning": { name: "GPU Provisioning", summary: "MIG slicing and fractional GPU allocation." },
  incidents: { name: "Incident Center", summary: "Incident response orchestration." },
  "ingestion-scheduler": { name: "Ingestion Scheduler", summary: "Scheduled chunking and vector indexing of sources." },
  "it-roadmap": { name: "IT Roadmap", summary: "Platform roadmap and initiative tracking." },
  "loan-document-review": { name: "Loan Document Review", summary: "AI-extracted loan fields with highlights on the source PDF." },
  "model-provenance": { name: "Model Provenance", summary: "Model signing, SBOMs and supply-chain checks." },
  "model-risk-register": { name: "Model Factory & Approvals", summary: "Model risk ledger, maker-checker approvals and the governed model factory." },
  "mrmf-governance": { name: "MRMF Governance", summary: "RBI model risk management framework: control posture, inventory, validation and oversight." },
  "oncall-runbook": { name: "On-Call / Runbooks", summary: "On-call roster, runbook library and shift handover." },
  "opa-bundle-sync": { name: "OPA / Governance", summary: "Fleet-wide OPA policy bundle build, sync and workspace isolation." },
  "policy-lifecycle": { name: "Policy Lifecycle", summary: "Versioned policies with review, approval and rollback." },
  "policy-reports": { name: "Policy Reports", summary: "Policy decision analytics and change history." },
  "policy-synthesis": { name: "Policy Synthesis", summary: "AI-assisted policy drafting." },
  "privileged-access": { name: "Privileged Access", summary: "Just-in-time privileged access with approvals." },
  "regulatory-evidence": { name: "Regulatory Evidence", summary: "Evidence packs for RBI, DPDP and ISO 27001." },
  "siem-integration": { name: "SIEM Integration", summary: "Audit and security event forwarding to Splunk, ELK and other SIEMs." },
  "spire-identity": { name: "SPIRE Identity", summary: "SPIFFE/SPIRE workload identity and certificates." },
  "threat-intelligence": { name: "Threat Intelligence", summary: "MITRE ATT&CK mapping and IOC feeds." },
  "vendor-sla": { name: "Vendor SLA", summary: "Model and service vendor SLA tracking." },
  "zero-trust-posture": { name: "Zero-Trust Posture", summary: "Continuous zero-trust validation." }
};

export const isEnterpriseFeature = (tabId: string): boolean =>
  Object.prototype.hasOwnProperty.call(ENTERPRISE_FEATURES, tabId);

// Enterprise Edition pages keep their place in the navigation with an "EE"
// badge and open a locked page (EnterpriseFeaturePage). Agent Studio has no
// entry in the role nav lists, so it goes right after the AI Assistant.
export const ENTERPRISE_BADGE_TITLE = "Enterprise licence: not included in the Community Edition";
export type EnterpriseNavItem = { id: string; label: string; hint: string; badge?: string; badgeTitle?: string };
export const withEnterpriseNav = <Group extends { items: EnterpriseNavItem[] }>(groups: Group[], showAgentStudio: boolean): Group[] => {
  const studio: EnterpriseNavItem = {
    id: "agent-studio-federis",
    label: ENTERPRISE_FEATURES["agent-studio-federis"]!.name,
    hint: "Build and run governed agent workflows"
  };
  let placed = !showAgentStudio || groups.some((group) => group.items.some((item) => item.id === studio.id));
  return groups.map((group) => ({
    ...group,
    items: group.items
      .flatMap((item) => {
        if (!placed && item.id === "ai-assistant") {
          placed = true;
          return [item, studio];
        }
        return [item];
      })
      .map((item) => (isEnterpriseFeature(item.id) ? { ...item, badge: "EE", badgeTitle: ENTERPRISE_BADGE_TITLE } : item))
  }));
};
