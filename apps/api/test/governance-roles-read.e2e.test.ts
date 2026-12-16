import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// The second line and the board committee work on models they did not build:
// the RMCB admin and the model validator read the model catalog and the Model
// Factory requests behind them, and change neither.

const config = {
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
  FEDERIS_AUTH_MODE: "disabled",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
};

let app: ReturnType<typeof createApp> | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("RMCB admin and model validator: read-only access to models", () => {
  for (const token of ["local-token-rmcb-admin", "local-token-model-validator"]) {
    it(`${token} reads the model catalog and the Model Factory requests`, async () => {
      app = createApp({ config });
      const headers = { authorization: `Bearer ${token}` };
      expect((await app.inject({ method: "GET", url: "/api/admin/models", headers })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/api/admin/model-build-requests", headers })).statusCode).toBe(200);
      const approve = await app.inject({
        method: "POST",
        url: "/api/admin/model-build-requests/00000000-0000-4000-8000-000000000000/approve",
        headers,
        payload: { approvalNote: "Should be refused for this role." }
      });
      expect(approve.statusCode).toBe(403);
    });
  }
});
