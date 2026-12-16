// Single source of truth for the "known-good" open-weight Hugging Face
// repos offered as quick picks across the admin app — previously
// duplicated as two separately hand-maintained copies (Model Factory's
// "Pull & Deploy" quick presets in ConfigPages.tsx, and a second literal
// list in AIStudioPage.tsx's base-model combobox) that could silently
// drift out of sync. Both now import this one list.
export type HfModelPreset = {
  id: string;
  /** Suggested target catalog id when used as a Pull & Deploy quick preset. */
  target: string;
  /** Suggested open-weight license id when used as a Pull & Deploy quick preset. */
  lic: string;
};

export const HF_MODEL_PRESETS: HfModelPreset[] = [
  { id: "meta-llama/Meta-Llama-3-8B-Instruct", target: "llama3-8b", lic: "Apache-2.0" },
  { id: "mistralai/Mistral-7B-Instruct-v0.3", target: "mistral-7b", lic: "Apache-2.0" },
  { id: "Qwen/Qwen2.5-Coder-7B-Instruct", target: "qwen-coder-7b", lic: "Apache-2.0" },
  { id: "deepseek-ai/DeepSeek-R1-Distill-Qwen-8B", target: "deepseek-r1-8b", lic: "MIT" },
  { id: "BAAI/bge-large-en-v1.5", target: "bge-embedding", lic: "MIT" }
];
