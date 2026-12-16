import { z } from "zod/v3";

// Image moderation behind a replaceable adapter. The detector Federis
// ships an integration for — NudeNet (integrations/nudenet-moderation) — is
// AGPL-3.0 (its weights build on Ultralytics YOLOv8), so it runs as its own
// separately deployed service, never inside the platform's images, and the
// platform reaches it only over HTTP through this adapter. Any service that
// speaks the same small contract can take its place:
//
//   POST <url>   {"image": "data:image/png;base64,..."}
//   200          {"category_scores": {"sexual": 0.93, ...}}   (scores 0..1, OpenAI category names)

export type ImageModeration = { categoryScores: Record<string, number> };

export interface ContentModerationProvider {
  readonly id: string;
  /** False when no image moderation is configured: callers refuse image input instead of passing it unchecked. */
  readonly available: boolean;
  moderateImage(input: { mediaType: string; bytes: Buffer }): Promise<ImageModeration>;
}

export class ContentModerationUnavailableError extends Error {
  constructor(detail: string) {
    super(`Image moderation is unavailable: ${detail}`);
    this.name = "ContentModerationUnavailableError";
  }
}

export class DisabledContentModerationProvider implements ContentModerationProvider {
  readonly id = "disabled";
  readonly available = false;
  async moderateImage(): Promise<ImageModeration> {
    throw new ContentModerationUnavailableError("no image moderation provider is configured (FEDERIS_MODERATION_PROVIDER_MODE).");
  }
}

/** Scores nothing (local demos and tests): every image comes back clean. */
export class DummyContentModerationProvider implements ContentModerationProvider {
  readonly id = "dummy";
  readonly available = true;
  async moderateImage(): Promise<ImageModeration> {
    return { categoryScores: {} };
  }
}

const ModerationResponseSchema = z.object({ category_scores: z.record(z.number().min(0).max(1)) });

export class HttpContentModerationProvider implements ContentModerationProvider {
  readonly id = "http";
  readonly available = true;

  constructor(
    private readonly options: { url: string; token?: string; timeoutMs: number; fetcher: typeof fetch }
  ) {}

  async moderateImage(input: { mediaType: string; bytes: Buffer }): Promise<ImageModeration> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      const response = await this.options.fetcher(this.options.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}) },
        body: JSON.stringify({ image: `data:${input.mediaType};base64,${input.bytes.toString("base64")}` }),
        signal: controller.signal
      });
      if (!response.ok) throw new ContentModerationUnavailableError(`the moderation service returned ${response.status}.`);
      const parsed = ModerationResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new ContentModerationUnavailableError("the moderation service's reply has an unexpected shape.");
      return { categoryScores: parsed.data.category_scores };
    } catch (error) {
      if (error instanceof ContentModerationUnavailableError) throw error;
      throw new ContentModerationUnavailableError(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const buildContentModerationProvider = (
  config: { FEDERIS_MODERATION_PROVIDER_MODE: "disabled" | "dummy" | "http"; FEDERIS_MODERATION_PROVIDER_URL?: string | undefined; FEDERIS_MODERATION_PROVIDER_TOKEN?: string | undefined; FEDERIS_MODERATION_PROVIDER_TIMEOUT_MS: number },
  fetcher: typeof fetch
): ContentModerationProvider => {
  if (config.FEDERIS_MODERATION_PROVIDER_MODE === "dummy") return new DummyContentModerationProvider();
  if (config.FEDERIS_MODERATION_PROVIDER_MODE === "http") {
    if (!config.FEDERIS_MODERATION_PROVIDER_URL) throw new Error("FEDERIS_MODERATION_PROVIDER_MODE=http needs FEDERIS_MODERATION_PROVIDER_URL.");
    return new HttpContentModerationProvider({
      url: config.FEDERIS_MODERATION_PROVIDER_URL,
      ...(config.FEDERIS_MODERATION_PROVIDER_TOKEN ? { token: config.FEDERIS_MODERATION_PROVIDER_TOKEN } : {}),
      timeoutMs: config.FEDERIS_MODERATION_PROVIDER_TIMEOUT_MS,
      fetcher
    });
  }
  return new DisabledContentModerationProvider();
};
