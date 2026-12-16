import { useState } from "react";

import type { Classification, LlmProviderProfileCreateRequest, LlmProviderStatus } from "@federis/contracts";

/** The register and edit forms of an inference provider, and which dialog is open. */
export function useProviderForm() {
  const [providerLabel, setProviderLabel] = useState("");
  const [providerType, setProviderType] = useState<LlmProviderProfileCreateRequest["providerType"]>("open_weight_gpu");
  const [providerUrl, setProviderUrl] = useState("");
  const [providerModels, setProviderModels] = useState("");
  const [providerCred, setProviderCred] = useState<LlmProviderProfileCreateRequest["credentialMode"]>("none");
  const [providerApiKey, setProviderApiKey] = useState("");
  const [providerSecretName, setProviderSecretName] = useState("");
  const [providerMinClearance, setProviderMinClearance] = useState<Classification>("SECRET");
  const [providerAutoRegister, setProviderAutoRegister] = useState(true);
  const [providerLicense, setProviderLicense] = useState<LlmProviderProfileCreateRequest["licensePolicy"]>("ALLOWED");
  const [providerSov, setProviderSov] = useState<LlmProviderProfileCreateRequest["sovereigntyMode"]>("private_network");
  // The status the edit dialog was opened with, apart from the dropdown's current value: it tells "the admin changed the
  // status" from "left it alone", so a plain field edit is not sent as a verify or disable action.
  const [providerStatus, setProviderStatus] = useState<LlmProviderStatus>("CONFIGURED");
  const [providerOriginalStatus, setProviderOriginalStatus] = useState<LlmProviderStatus>("CONFIGURED");
  const [showProviderModal, setShowProviderModal] = useState(false);
  const [editingProvider, setEditingProvider] = useState<({ id: string } & Record<string, unknown>) | null>(null);
  const [deletingProviderId, setDeletingProviderId] = useState<string | null>(null);
  const [providerActionBusy, setProviderActionBusy] = useState(false);
  return {
    providerLabel, setProviderLabel, providerType, setProviderType, providerUrl, setProviderUrl, providerModels, setProviderModels,
    providerCred, setProviderCred, providerApiKey, setProviderApiKey, providerSecretName, setProviderSecretName,
    providerMinClearance, setProviderMinClearance, providerAutoRegister, setProviderAutoRegister, providerLicense, setProviderLicense,
    providerSov, setProviderSov, providerStatus, setProviderStatus, providerOriginalStatus, setProviderOriginalStatus,
    showProviderModal, setShowProviderModal, editingProvider, setEditingProvider, deletingProviderId, setDeletingProviderId,
    providerActionBusy, setProviderActionBusy
  };
}

export type ProviderForm = ReturnType<typeof useProviderForm>;
