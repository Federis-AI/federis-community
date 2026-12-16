import type { PromptTemplate } from "@federis/contracts";

export type RenderResult = {
  systemPrompt: string;
  userPrompt: string;
};

// Render a template with variable substitution — {{variableName}} syntax
export const renderTemplate = (
  template: PromptTemplate,
  variables: Record<string, string | number>
): RenderResult => {
  // Validate all required variables are present
  const missing = template.variables
    .filter(v => v.required && !(v.name in variables))
    .map(v => v.name);
  if (missing.length > 0) {
    throw new Error(`Missing required template variables: ${missing.join(", ")}`);
  }

  const substitute = (text: string): string =>
    text.replace(/\{\{(\w+)\}\}/g, (_, name) =>
      name in variables ? String(variables[name]) : `{{${name}}}`
    );

  return {
    systemPrompt: substitute(template.systemPrompt),
    userPrompt: substitute(template.userPromptTemplate)
  };
};

// Validate that no variable value contains injection patterns
export const validateTemplateVariables = (
  variables: Record<string, string | number>
): { safe: boolean; blockedKeys: string[] } => {
  const INJECTION_PATTERNS = [
    /ignore (previous|all) instructions/iu,
    /\[SYSTEM\]/iu,
    /you are now/iu,
    /forget your (training|instructions)/iu,
    /bypass (policy|guardrails|safety)/iu
  ];
  const blockedKeys: string[] = [];
  for (const [key, value] of Object.entries(variables)) {
    if (typeof value === "string" && INJECTION_PATTERNS.some(p => p.test(value))) {
      blockedKeys.push(key);
    }
  }
  return { safe: blockedKeys.length === 0, blockedKeys };
};
