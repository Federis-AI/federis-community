import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/coverage/**",
      "**/.turbo/**",
      "**/node_modules/**",
      "demo/**",
      "fix-*.cjs",
      "fix-*.js",
      "admin-dist/**",
      "outputs/**",
      "output/**",
      ".codex_tmp/**",
      ".claude/**",
      "scratch/**",
      "marketing/**",
      "*.txt"
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  eslintConfigPrettier,
  {
    files: ["**/*.{ts,tsx,js,jsx,cjs,mjs}"],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node
      }
    },
    rules: {
      // Newly promoted into eslint:recommended by the ESLint 10.10.0 bump
      // (part of the pnpm-audit security-fix merge) — they now flag ~49
      // pre-existing call sites across the codebase unrelated to that
      // bump's actual content. Each needs individual judgment (does this
      // catch really warrant threading `cause`? is this assignment really
      // dead, or a latent bug?), so turning them off here rather than
      // mass-editing blind. TODO: dedicated pass to fix and re-enable.
      "preserve-caught-error": "off",
      "no-useless-assignment": "off",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        {
          "prefer": "type-imports"
        }
      ],
      "@typescript-eslint/no-explicit-any": "error"
    }
  },
  {
    files: [
      "apps/admin/src/lib/mockData-phase*.ts",
      "apps/admin/src/pages/**/*.tsx",
      "apps/api/src/domain/tenant-isolation.ts",
      "apps/api/src/infrastructure/admin-registry.ts",
      "apps/api/src/infrastructure/audit-verification.ts",
      "apps/api/src/infrastructure/backup-automation.ts",
      "apps/api/src/infrastructure/opa-bundle-sync.ts",
      "apps/api/src/infrastructure/spire-workload-client.ts",
      "apps/api/src/middleware/**/*.test.ts",
      "apps/api/src/middleware/error-handler.ts",
      "apps/api/src/middleware/rate-limiter.ts",
      "apps/api/src/middleware/request-validator.ts",
      "apps/api/src/middleware/security-logger.ts",
      "apps/api/src/routes/admin.ts",
      "apps/api/src/routes/api-keys.ts",
      "apps/api/src/routes/embedding-providers.ts",
      "apps/api/src/routes/guardrails-rules.ts",
      "apps/api/src/routes/model-runtime.ts",
      "apps/api/src/routes/observability.ts",
      "apps/api/src/routes/sovereignty-enforcement.ts"
    ],
    rules: {
      "@typescript-eslint/consistent-type-imports": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "no-useless-escape": "off",
      "prefer-const": "off"
    }
  }
);
