import type { FastifyInstance } from "fastify";

// Whether a model can serve a request right now, under GPU scheduling
// (infrastructure/gpu-scheduling.ts): a model on an exclusive GPU that
// isn't loaded is switched to and reported as loading, with an ETA the
// client waits out (Retry-After) before resending; one an admin turned off
// on a shared GPU says so. Anything the scheduler doesn't manage is ready.

export const MODEL_LOADING_ERROR_CODE = "FEDERIS-MODEL-LOADING";
export const MODEL_NOT_RUNNING_ERROR_CODE = "FEDERIS-MODEL-NOT-RUNNING";

export type ModelNotReady = {
  status: 503;
  retryAfterSeconds?: number;
  body: {
    productName: "Federis AI";
    errorCode: string;
    message: string;
    modelId: string;
    retryAfterSeconds?: number;
  };
};

export const checkModelReady = async (app: FastifyInstance, modelId: string): Promise<ModelNotReady | undefined> => {
  if (!app.gpuScheduler) return undefined;
  const readiness = await app.gpuScheduler.ensureModelReady(modelId).catch(() => ({ ready: true as const }));
  if (readiness.ready) return undefined;
  if (readiness.reason === "LOADING") {
    return {
      status: 503,
      retryAfterSeconds: readiness.etaSeconds,
      body: {
        productName: "Federis AI",
        errorCode: MODEL_LOADING_ERROR_CODE,
        message: readiness.message,
        modelId,
        retryAfterSeconds: readiness.etaSeconds
      }
    };
  }
  return {
    status: 503,
    body: { productName: "Federis AI", errorCode: MODEL_NOT_RUNNING_ERROR_CODE, message: readiness.message, modelId }
  };
};
