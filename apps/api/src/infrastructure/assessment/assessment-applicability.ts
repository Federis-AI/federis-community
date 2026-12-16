import { writesText, type ApprovedModelRecord } from "@federis/contracts";

// Which models the fairness and hallucination assessments can measure. Both
// put text questions to the model and judge its text answers, so they apply
// to every generation model that writes text — chat and instruction models,
// and vision-language models (an image input is optional; a text prompt is
// not). They do not
// apply to models that produce something other than an answer: embeddings,
// detections, transcripts, rendered images, or a guard model's safety
// verdicts. The assessment that does apply to those is the one for their own
// output (e.g. retrieval quality for an embedding model).

export type AssessmentApplicability =
  { applicable: true } | { applicable: false; reason: string };

type AssessedModel = Partial<
  Pick<ApprovedModelRecord, "task" | "runtimeTarget" | "tritonBackend" | "outputModalities">
>;

const TASK_REASON: Record<string, string> = {
  embed: "it is an embedding model: it returns vectors, not answers",
  detect: "it is a detection model: it returns detections, not answers",
  transcribe:
    "it is a transcription model: it returns transcripts of audio, not answers"
};

const notApplicable = (reason: string): AssessmentApplicability => ({
  applicable: false,
  reason: `Fairness and hallucination assessments do not apply to this model: ${reason}.`
});

export const assessmentApplicability = (
  model: AssessedModel,
  isGuardModel = false
): AssessmentApplicability => {
  const task = model.task ?? "generate";
  if (task !== "generate")
    return notApplicable(
      TASK_REASON[task] ?? `its task is "${task}", not text generation`
    );
  if (!writesText(model)) return notApplicable("it does not write text");
  if (isGuardModel)
    return notApplicable(
      "it is a guard model: it returns safety verdicts on other models' text, not answers"
    );
  return { applicable: true };
};
