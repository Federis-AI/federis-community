import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";

const baseUrl = (process.env.FEDERIS_BASE_URL ?? "http://localhost:4000")
  .replace(/\/+$/, "")
  .replace(/\/v1$/, "");
const apiKey = process.env.FEDERIS_API_KEY ?? "local-demo-key";
const userId = process.env.FEDERIS_USER_ID ?? "admin-fc28dc13";
const model = process.env.FEDERIS_MODEL ?? "federis-secure-mini";

let capturedTraceId = null;

const federis = createOpenAI({
  baseURL: `${baseUrl}/v1`,
  apiKey,
  headers: {
    "x-federis-user-id": userId
  },
  fetch: async (url, init) => {
    const res = await fetch(url, init);
    capturedTraceId = res.headers.get("x-federis-trace-id") ?? capturedTraceId;
    return res;
  }
});

try {
  const { text } = await generateText({
    model: federis(model),
    prompt: "Summarize why fail-closed policy enforcement matters for enterprise AI (contact: jane@example.com)."
  });
  console.log("Response:", text);
} catch (error) {
  console.error("Governed request blocked or failed:", error instanceof Error ? error.message : error);
}

if (capturedTraceId) {
  const auditRes = await fetch(`${baseUrl}/api/audit?traceId=${encodeURIComponent(capturedTraceId)}`, {
    headers: {
      authorization: `Bearer ${apiKey}`,
      "x-federis-user-id": userId
    },
    signal: AbortSignal.timeout(10_000)
  });
  if (auditRes.ok) {
    const audit = await auditRes.json();
    console.log("Audit verification:", audit.verification);
  }
}
