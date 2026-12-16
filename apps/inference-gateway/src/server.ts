import { createInferenceGatewayApp, loadInferenceGatewayConfig } from "./app.js";

const start = async (): Promise<void> => {
  const config = loadInferenceGatewayConfig();
  const app = createInferenceGatewayApp({ config });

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
