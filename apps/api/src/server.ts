import { createApp } from "./app.js";
import { loadApiConfigAsync } from "./infrastructure/config.js";
import { assertValidProductionConfig, getValidationSummary } from "./infrastructure/startup-validation.js";

const start = async (): Promise<void> => {
  const config = await loadApiConfigAsync();

  // Validate production configuration before starting
  try {
    assertValidProductionConfig(config);

    const summary = getValidationSummary(config);
    console.log(`✓ Configuration validation passed (profile: ${summary.profile})`);

    if (summary.warnings > 0) {
      console.log(`  ${summary.warnings} warning(s) - review logs above`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const app = createApp({ config });

  try {
    await app.listen({
      host: config.FEDERIS_API_HOST,
      port: config.FEDERIS_API_PORT
    });
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
};

void start();
