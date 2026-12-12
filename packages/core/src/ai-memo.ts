import { z } from "zod";
export { buildAiMemoSummary } from "./memo-summary.js";

export const geminiMemoModels = ["gemini-4-hydrogen", "gemini-3.5-flash-lite"] as const;
export type GeminiMemoModel = typeof geminiMemoModels[number];

const cents = z.string().regex(/^-?(?:0|[1-9][0-9]{0,29})$/);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const summarySchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  period: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/).optional(),
  transactionCount: count,
  payoutCount: count,
  varianceCauseCount: count,
  openingClearingBalanceCents: cents,
  grossSalesCents: cents,
  gatewayFeesCents: cents,
  refundsCents: cents,
  disputePrincipalCents: cents,
  disputeFeesCents: cents,
  disputeReversalsCents: cents,
  rollingReserveHoldCents: cents,
  rollingReserveReleaseCents: cents,
  cutoverInTransitCents: cents,
  expectedPayoutNetCents: cents,
  reportedPayoutNetCents: cents,
  endingClearingBalanceCents: cents,
  bankVarianceCents: cents.optional(),
});

export type AiMemoSummary = z.infer<typeof summarySchema>;
const memoSchema = z.strictObject({
  summary: z.string().trim().min(1).max(1200),
  varianceExplanation: z.string().trim().min(1).max(2000),
  recommendedActions: z.array(z.string().trim().min(1).max(500)).min(1).max(8),
});
export type AiMemo = z.infer<typeof memoSchema>;

const responseEnvelope = z.object({
  candidates: z.array(z.object({
    finishReason: z.string().optional(),
    content: z.object({ parts: z.array(z.object({ thought: z.boolean().optional(), text: z.string().optional() })) }),
  })).min(1),
});

export interface AiMemoOptions {
  apiKey: string;
  model?: GeminiMemoModel;
  fetch?: typeof fetch;
}

export class AiMemoError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "AiMemoError";
  }
}

export async function generateAiMemo(summary: AiMemoSummary, options: AiMemoOptions): Promise<AiMemo> {
  // Validate the outbound shape before creating the request. Even extra fields are rejected.
  const metrics = summarySchema.safeParse(summary);
  if (!metrics.success) throw new AiMemoError("Expected only aggregated reconciliation metrics");
  const model = options.model ?? "gemini-3.5-flash-lite";
  if (!geminiMemoModels.includes(model)) throw new AiMemoError("Unsupported Gemini memo model");
  if (!options.apiKey.trim() || /[\r\n]/.test(options.apiKey)) throw new AiMemoError("Missing or invalid Gemini API key");
  const fetchGemini = options.fetch ?? ((url, init) => fetch(url, init));
  const requestBody = {
    contents: [{ parts: [{ text: JSON.stringify(metrics.data) }] }],
    systemInstruction: { parts: [{ text: "Write an audit memo for a bookkeeper using only the aggregated input. Amounts are integer cents in the given settlement currency. Explain observable variances and list checks for unresolved differences. Avoid claiming a specific transaction caused a variance. An absent bank variance means the bank was not checked." }] },
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          summary: { type: "STRING" },
          varianceExplanation: { type: "STRING" },
          recommendedActions: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["summary", "varianceExplanation", "recommendedActions"],
      },
    },
  };
  let response: Response;
  try {
    response = await fetchGemini(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": options.apiKey },
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
      body: JSON.stringify(requestBody),
    });
  } catch {
    throw new AiMemoError("Gemini request failed or timed out");
  }
  if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect" || response.redirected) {
    throw new AiMemoError("Gemini redirects are blocked", response.status);
  }
  if (!response.ok) throw new AiMemoError(`Gemini request failed with HTTP ${response.status}`, response.status);

  try {
    const envelope = responseEnvelope.parse(await response.json());
    const candidate = envelope.candidates[0]!;
    if (candidate.finishReason && candidate.finishReason !== "STOP") throw new Error("Incomplete Gemini response");
    const content = candidate.content.parts.filter(part => part.thought !== true).map(part => part.text ?? "").join("");
    return memoSchema.parse(JSON.parse(content));
  } catch {
    throw new AiMemoError("Gemini response did not match the memo schema");
  }
}
