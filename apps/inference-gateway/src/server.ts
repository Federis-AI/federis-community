import { createInferenceGatewayApp, loadInferenceGatewayConfig } from "./app.js";

const start = async (): Promise<void> => {
  const config = loadInferenceGatewayConfig();
  const app = createInferenceGatewayApp({ config });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, "Shutting down inference gateway");
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      app.log.error(error, "Error during inference gateway shutdown");
      process.exit(1);
    }
  };

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));

  try {
    await app.listen({
      host: config.FEDERIS_INFERENCE_GATEWAY_HOST,
      port: config.FEDERIS_INFERENCE_GATEWAY_PORT
    });
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
};

void start();
