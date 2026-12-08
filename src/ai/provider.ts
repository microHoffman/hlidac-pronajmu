import type { Image } from "../http/image.ts";

export interface AiRequest {
  prompt: string;
  schema: object;
  images: Image[];
}

export interface AiResponse {
  json: unknown;
  model: string;
  ms: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export type AiErrorKind = "usage_limit" | "auth" | "timeout" | "bad_output" | "failed";

export class AiError extends Error {
  readonly kind: AiErrorKind;
  constructor(kind: AiErrorKind, message: string) {
    super(message);
    this.name = "AiError";
    this.kind = kind;
  }
}

export interface AiProvider {
  readonly name: string;
  run(req: AiRequest): Promise<AiResponse>;
}

/** Map an error text from the provider to a kind the bot can explain. */
export function classifyAiError(text: string): AiErrorKind {
  const t = text.toLowerCase();
  if (/usage limit|rate limit|quota|too many requests|429|limit reached/.test(t)) return "usage_limit";
  if (/401|unauthori[sz]ed|not logged in|login|refresh token|token expired|re-?authenticate/.test(t)) return "auth";
  return "failed";
}
