import { describe, expect, it, vi } from "vitest";
import { AiMemoError, buildAiMemoSummary, generateAiMemo, generateSampleDataset, reconcile } from "../src/index.js";

const data = generateSampleDataset();
const aggregate = buildAiMemoSummary(reconcile([
  { csv: data.balanceTransactionsCsv }, { csv: data.payoutsCsv }, { csv: data.bankStatementCsv },
], { period: data.period }));
const memo = {
  summary: "The gateway shows a 12.43 USD clearing balance.",
  varianceExplanation: "The reserve hold and later settlement explain the open balance in aggregate.",
  recommendedActions: ["Review the subsequent payout."],
};
const responseWith = (content: unknown) => Response.json({
  candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(content) }] } }],
});

describe("Gemini AI memo", () => {
  it("uses the required endpoint, API key header, manual redirect and timeout with anonymized metrics", async () => {
    const response = responseWith(memo);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
    await expect(generateAiMemo(aggregate, { apiKey: "test-key", fetch })).resolves.toEqual(memo);
    const [url, request] = fetch.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
    expect(request).toMatchObject({ method: "POST", redirect: "manual", headers: { "x-goog-api-key": "test-key" } });
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    expect(request?.signal?.aborted).toBe(false);
    const body = JSON.parse(String(request?.body));
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(JSON.parse(body.contents[0].parts[0].text)).toMatchObject({
      transactionCount: 240, endingClearingBalanceCents: "1243", bankVarianceCents: "0",
    });
    expect(request?.body).not.toContain("txn_nov_reserve_hold");
    expect(request?.body).not.toContain("test-key");
  });

  it("strips thinking parts before parsing and joins split JSON text", async () => {
    const text = JSON.stringify(memo);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      candidates: [{ content: { parts: [
        { thought: true, text: "This is not JSON" }, { text: text.slice(0, 42) },
        { thought: true, text: "Ignore this too." }, { text: text.slice(42) },
      ] } }],
    }));
    await expect(generateAiMemo(aggregate, { apiKey: "test-key", fetch, model: "gemini-4-hydrogen" })).resolves.toEqual(memo);
    expect(fetch.mock.calls[0]?.[0]).toContain("gemini-4-hydrogen:generateContent");
  });

  it.each([301, 302, 307, 308])("rejects redirects (%i) without a follow-up fetch", async status => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, {
      status, headers: { Location: "https://redirect.example/" },
    }));
    await expect(generateAiMemo(aggregate, { apiKey: "test-key", fetch })).rejects.toMatchObject({ status, message: /redirects are blocked/ });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects unexpected outbound fields before network access", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const contaminated = { ...aggregate, rawRows: ["Customer Name"] };
    await expect(generateAiMemo(contaminated, { apiKey: "test-key", fetch })).rejects.toBeInstanceOf(AiMemoError);
    await expect(generateAiMemo({ ...aggregate, endingClearingBalanceCents: "12.43" }, { apiKey: "test-key", fetch }))
      .rejects.toThrow(/only aggregated/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([{ summary: "Missing details" }, { ...memo, extra: true }, { ...memo, recommendedActions: [] }])(
    "rejects responses outside the strict memo schema",
    async content => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(responseWith(content));
      await expect(generateAiMemo(aggregate, { apiKey: "test-key", fetch })).rejects.toThrow(/memo schema/);
    },
  );

  it("preserves HTTP status for quota and service-error handling", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 429 }));
    await expect(generateAiMemo(aggregate, { apiKey: "test-key", fetch })).rejects.toMatchObject({ status: 429 });
  });
});
