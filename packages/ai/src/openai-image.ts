import type { ImageProvider } from "./types.js";

export type OpenAiImageQuality = "auto" | "low" | "medium" | "high";

export interface OpenAiImageOptions {
  apiKey: string;
  /** gpt-image-1-mini (default) — same style-understanding as gpt-image-1 at ~10x lower cost. */
  model?: string;
  /**
   * Quality tier (gpt-image-1 / gpt-image-1-mini). "low" is the default: on
   * gpt-image-1-mini that's ~$0.006/image (~$0.09 for a 15-beat story) while
   * still rendering the stick-figure + colorful-scene style faithfully.
   */
  quality?: OpenAiImageQuality;
}

/**
 * OpenAI image generation for Story Studio frames. Uses the same API key as the
 * TTS provider. Returns base64 PNG; portrait 1024x1536 (2:3) is the closest
 * size to 9:16 — the assembler scales to cover 1080x1920 and center-crops the
 * ~8% side overflow for full-bleed frames (prompts keep subjects centered). gpt-image-1-mini is the default model — an
 * instruction-following model that honours "simple stick figures + colorful
 * background" (which pure diffusion models like FLUX will not), at a fraction of
 * gpt-image-1's cost.
 *
 * Note: gpt-image models require organization verification on some accounts — a
 * 403 here is handled upstream by falling back to a plain card, so one
 * unverified account never sinks the pipeline.
 */
export class OpenAiImageProvider implements ImageProvider {
  private readonly model: string;
  private readonly quality: OpenAiImageQuality;
  /**
   * The model actually used for requests. Starts as the configured model and
   * switches permanently to the DALL·E fallback the first time the configured
   * model comes back unavailable for this account (e.g. a gpt-image model the
   * org isn't verified for, or a retired/misspelled model id). Caching it means
   * only the first frame of a video pays the failed probe, not all N.
   */
  private activeModel: string;

  constructor(private readonly opts: OpenAiImageOptions) {
    this.model = opts.model || "gpt-image-1";
    this.quality = opts.quality || "low";
    this.activeModel = this.model;
  }

  /**
   * Generate with retries: 429s (rate limits from our 3-way concurrency) and
   * 5xx/network blips are transient and MUST NOT surface as a blank card in a
   * finished video — back off (honouring Retry-After) and try again. Other 4xx
   * (moderation blocks, bad params) are deterministic; fail fast so the caller
   * can fall back differently.
   *
   * With `referenceImage`, this EDITS the previous frame instead of drawing from
   * scratch (POST /v1/images/edits, multipart) — the character-consistency lever
   * for animated shorts, where the same stick figures have to survive across
   * independently generated clips. Any failure of the edit path falls back to a
   * plain generation, so the worst case is exactly the old behaviour.
   */
  async generate(input: {
    prompt: string;
    size?: string;
    referenceImage?: Buffer;
  }): Promise<{ image: Buffer; ext: "png" }> {
    if (input.referenceImage) {
      try {
        return await this.edit(input.prompt, input.referenceImage, input.size);
      } catch (err) {
        // Never fatal: an unavailable edits endpoint, an unverified org, or a
        // moderation block on the edit just means this frame is drawn fresh.
        console.warn(`[image] edit-from-previous-frame failed, drawing fresh: ${String(err).slice(0, 200)}`);
      }
    }
    try {
      return await this.generateWith(this.activeModel, input);
    } catch (err) {
      // The configured model is unusable for this account (a gpt-image model the
      // org isn't verified for, or a retired/misspelled id → 400 "model does not
      // exist"). Switch to the always-available DALL·E model for this frame and
      // every one after it, so a bad model id can never silently blank a video.
      if (this.activeModel !== DALLE_FALLBACK && isModelUnavailable(err)) {
        console.warn(
          `[image] model "${this.activeModel}" unavailable for this account ` +
            `(${String(err).slice(0, 160)}); falling back to ${DALLE_FALLBACK} for the rest of this video`,
        );
        this.activeModel = DALLE_FALLBACK;
        return await this.generateWith(DALLE_FALLBACK, input);
      }
      throw err;
    }
  }

  /** One model's generation with transient-error (429/5xx/network) retries. */
  private async generateWith(
    model: string,
    input: { prompt: string; size?: string },
  ): Promise<{ image: Buffer; ext: "png" }> {
    const MAX_ATTEMPTS = 3;
    let lastErr: unknown = new Error("OpenAI image: no attempts made");
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let res: Response;
      try {
        res = await fetch("https://api.openai.com/v1/images/generations", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.opts.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(this.requestBody(model, input.prompt, input.size)),
        });
      } catch (err) {
        lastErr = err; // network blip — retry
        if (attempt < MAX_ATTEMPTS) await sleep(1500 * attempt);
        continue;
      }
      if (res.ok) {
        const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
        const datum = json.data?.[0];
        if (datum?.b64_json) return { image: Buffer.from(datum.b64_json, "base64"), ext: "png" };
        // dall-e returns a short-lived URL instead of inline bytes — download it.
        if (datum?.url) {
          const imgRes = await fetch(datum.url);
          if (!imgRes.ok) throw new Error(`OpenAI image url download failed (${imgRes.status})`);
          return { image: Buffer.from(await imgRes.arrayBuffer()), ext: "png" };
        }
        throw new Error("OpenAI image returned neither b64_json nor url");
      }
      const detail = await res.text().catch(() => "");
      lastErr = new Error(`OpenAI image failed (${res.status}): ${detail.slice(0, 200)}`);
      if (res.status !== 429 && res.status < 500) throw lastErr; // deterministic 4xx
      if (attempt < MAX_ATTEMPTS) {
        const retryAfterSec = Number(res.headers.get("retry-after"));
        await sleep(Math.max(Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : 0, 1500 * attempt));
      }
    }
    throw lastErr;
  }

  /**
   * Build the generations request body for a model family. gpt-image-* and
   * dall-e-* share the endpoint but diverge on parameters: dall-e-3 accepts only
   * a fixed set of sizes, uses "standard"/"hd" quality, and returns a URL unless
   * response_format is "b64_json"; gpt-image-* reject response_format and take
   * tiered quality + the 2:3 portrait size directly.
   */
  private requestBody(model: string, prompt: string, size?: string): Record<string, unknown> {
    if (model.startsWith("dall-e")) {
      // NB: no response_format. OpenAI's current Images API rejects it
      // ("Unknown parameter: 'response_format'"); dall-e returns a `url` which
      // the caller downloads. gpt-image returns b64_json directly.
      return {
        model,
        prompt,
        size: dalleSize(size),
        quality: this.quality === "high" ? "hd" : "standard",
        n: 1,
      };
    }
    return { model, prompt, size: size || "1024x1536", quality: this.quality, n: 1 };
  }

  /**
   * Edit an existing frame forward: POST /v1/images/edits, multipart/form-data
   * (the edits endpoint takes form fields, not JSON). gpt-image models return
   * b64_json by default, so no response_format is sent.
   */
  private async edit(prompt: string, reference: Buffer, size?: string): Promise<{ image: Buffer; ext: "png" }> {
    const form = new FormData();
    form.append("model", this.activeModel);
    form.append("prompt", prompt);
    form.append("size", size || "1024x1536");
    form.append("quality", this.quality);
    form.append("n", "1");
    // Uint8Array copy: Buffer's view may be a slice of a larger pooled
    // ArrayBuffer, which would upload surrounding bytes.
    form.append("image", new Blob([new Uint8Array(reference)], { type: "image/png" }), "frame.png");

    const res = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      // No Content-Type header — fetch sets it with the multipart boundary.
      headers: { Authorization: `Bearer ${this.opts.apiKey}` },
      body: form,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`OpenAI image edit failed (${res.status}): ${detail.slice(0, 200)}`);
    }
    const json = (await res.json()) as { data?: Array<{ b64_json?: string }> };
    const b64 = json.data?.[0]?.b64_json;
    if (!b64) throw new Error("OpenAI image edit returned no b64_json");
    return { image: Buffer.from(b64, "base64"), ext: "png" };
  }
}

/**
 * Always-available fallback image model. DALL·E 3 needs no org verification, so
 * it works on any account with image credits — the safety net when a configured
 * gpt-image model is unavailable.
 */
const DALLE_FALLBACK = "dall-e-3";

/** Map any requested size to the nearest size DALL·E 3 actually supports. */
function dalleSize(size?: string): "1024x1024" | "1792x1024" | "1024x1792" {
  const [w, h] = (size || "1024x1536").split("x").map(Number);
  if (w && h && h > w) return "1024x1792"; // portrait (9:16 shorts)
  if (w && h && w > h) return "1792x1024"; // landscape
  return "1024x1024";
}

/**
 * True when an error means the model id itself is unusable for this account —
 * a 400 "model does not exist"/invalid model, or a 403 org-not-verified — as
 * opposed to a transient or content error. These are the only cases where
 * switching models (rather than retrying the same one) is the right response.
 */
function isModelUnavailable(err: unknown): boolean {
  const m = String(err);
  const modelDoesNotExist =
    /\(400\)/.test(m) &&
    /model/i.test(m) &&
    /(does not exist|invalid_value|not found|unsupported|invalid model)/i.test(m);
  const notVerified = /\(403\)/.test(m) && /(verif|not have access|must be|do not have access)/i.test(m);
  return modelDoesNotExist || notVerified;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
