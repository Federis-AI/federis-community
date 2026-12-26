import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";

const federis = createOpenAI({
  baseURL: process.env.FEDERIS_BASE_URL ?? "http://localhost:4000/v1",
  apiKey: process.env.FEDERIS_API_KEY ?? "demo-key"
});

const { text } = await generateText({
  model: federis(process.env.FEDERIS_MODEL ?? "llama3.2:3b"),
  prompt: "Explain why fail-closed policy enforcement matters for enterprise AI in two sentences."
});

console.log(text);
