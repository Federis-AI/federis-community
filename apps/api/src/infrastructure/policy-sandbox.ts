import { randomUUID } from "node:crypto";

// A Rego sandbox over the deployment's own OPA. The policy is loaded under a
// package of its own, so whatever package it declares, it never replaces a
// live policy, and it is removed again whatever happens.

export type SandboxError = { message: string; row?: number | undefined; col?: number | undefined };

export type SandboxOutcome = {
  valid: boolean;
  errors: SandboxError[];
  result?: unknown;
  decision?: "ALLOW" | "DENY";
};

export class SandboxUnavailableError extends Error {}

type Options = { opaUrl: string; fetcher?: typeof fetch; timeoutMs?: number };

const PACKAGE_LINE = /^\s*package\s+[\w.]+[ \t]*$/mu;

export const sandboxPolicy = async (rego: string, input: Record<string, unknown> | undefined, options: Options): Promise<SandboxOutcome> => {
  if (!PACKAGE_LINE.test(rego)) {
    return { valid: false, errors: [{ message: "A policy must declare its package on a line of its own (for example: package platform.sovereignty)." }] };
  }
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const id = `s${randomUUID().replaceAll("-", "")}`;
  const policyUrl = new URL(`/v1/policies/federis-sandbox-${id}`, options.opaUrl).toString();
  // The package line is replaced in place, so OPA's line numbers are the author's.
  const isolated = rego.replace(PACKAGE_LINE, `package federis_sandbox.${id}`);

  const call = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new SandboxUnavailableError(`OPA could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  let loaded = false;
  try {
    const put = await call(policyUrl, { method: "PUT", headers: { "content-type": "text/plain" }, body: isolated });
    if (put.status === 400) {
      const body = (await put.json().catch(() => ({}))) as { errors?: Array<{ message?: string; location?: { row?: number; col?: number } }>; message?: string };
      const errors = (body.errors?.length ? body.errors : [{ message: body.message ?? "OPA rejected the policy." }]).map((error) => ({
        message: error.message ?? "OPA rejected the policy.",
        row: error.location?.row,
        col: error.location?.col
      }));
      return { valid: false, errors };
    }
    if (!put.ok) throw new SandboxUnavailableError(`OPA refused to load the policy: HTTP ${put.status}.`);
    loaded = true;
    if (input === undefined) return { valid: true, errors: [] };

    const evaluation = await call(new URL(`/v1/data/federis_sandbox/${id}`, options.opaUrl).toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input })
    });
    if (!evaluation.ok) throw new SandboxUnavailableError(`OPA could not evaluate the policy: HTTP ${evaluation.status}.`);
    const { result } = (await evaluation.json()) as { result?: unknown };
    const allow = (result as { allow?: unknown } | undefined)?.allow;
    return { valid: true, errors: [], result, decision: allow === true ? "ALLOW" : "DENY" };
  } finally {
    if (loaded) await call(policyUrl, { method: "DELETE" }).catch(() => undefined);
  }
};
