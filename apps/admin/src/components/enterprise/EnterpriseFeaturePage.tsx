// Copyright (c) 2026 AI Arsenal Private Limited.
// SPDX-License-Identifier: Apache-2.0

import { ExternalLink, Lock } from "lucide-react";

import { ENTERPRISE_CONTACT_URL, ENTERPRISE_FEATURES } from "../../lib/enterprise-features.js";
import "../../styles/enterprise-feature.css";

type Props = { tabId: string; onBack: () => void };

// Shown in place of a console page that ships only in the Enterprise Edition.
export function EnterpriseFeaturePage({ tabId, onBack }: Props) {
  const feature = ENTERPRISE_FEATURES[tabId];
  if (!feature) return null;
  return (
    <section className="ee-locked" aria-labelledby="ee-locked-title">
      <div className="ee-locked__card">
        <span className="ee-locked__badge">
          <Lock size={12} aria-hidden="true" /> Enterprise licence
        </span>
        <h2 id="ee-locked-title" className="ee-locked__title">{feature.name}</h2>
        <p className="ee-locked__summary">{feature.summary}</p>
        <p className="ee-locked__note">
          This page is part of the Federis AI Enterprise Edition, which is commercially licensed and not included in
          the Apache-2.0 Community Edition you are running.
        </p>
        <div className="ee-locked__actions">
          <a className="ee-locked__link" href={ENTERPRISE_CONTACT_URL} target="_blank" rel="noopener noreferrer">
            Contact AI Arsenal <ExternalLink size={14} aria-hidden="true" />
          </a>
          <button type="button" className="ee-locked__back" onClick={onBack}>
            Back to dashboard
          </button>
        </div>
      </div>
    </section>
  );
}
