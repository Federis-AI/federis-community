import { buildGateway, loadGatewayConfig } from "./app.js";

const app = buildGateway(loadGatewayConfig(process.env));

try {
  await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 8090) });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
