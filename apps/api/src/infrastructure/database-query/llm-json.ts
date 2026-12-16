// Shared by QueryRouter and QueryGenerationService — both make an internal,
// non-user-facing LLM call and need to pull one JSON object out of a text
// completion (a fenced ```json block if the model added one, otherwise the
// first balanced {...} span).
export const extractJsonObject = (text: string): unknown => {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("No JSON object found in model output");
  }
  return JSON.parse(candidate.slice(start, end + 1));
};
