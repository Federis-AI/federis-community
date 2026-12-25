import { buildGateway, loadGatewayConfig } from "./app.js";

const app = buildGateway(loadGatewayConfig(process.env));

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, "Shutting down multimodal gateway");
  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error(error, "Error during multimodal gateway shutdown");
    process.exit(1);
  }
};

process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));

try {
  await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 8090) });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
