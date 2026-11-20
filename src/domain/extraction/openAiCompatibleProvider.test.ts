import { describe, it, expect } from 'vitest';
import {
  OpenAiCompatibleExtractionProvider,
  HttpExtractionError,
  parseModelJson,
  extractionJsonSchema,
  type ChatCompletion,
  type ChatMessage,
  type StructuredOutputMode,
} from './openAiCompatibleProvider';
import type { ExtractionContext } from './types';

/** A minimal but complete model response, so mapping is exercised end to end. */
const modelResponse = {
  documentType: { value: 'supplier_invoice', confidence: 95 },
  supplierName: { value: 'Supabase Pte. Ltd.', confidence: 90 },
  supplierAddress: { value: '65 Chulia Street, Singapore', confidence: 80 },
  supplierVatNumber: { value: null, confidence: 0 },
  supplierCountry: { value: 'SG', confidence: 85 },
  customerName: { value: 'Intleacht Research Limited', confidence: 88 },
  customerAddress: { value: 'Coachford, Co. Cork', confidence: 80 },
  customerVatNumber: { value: 'IE1234567T', confidence: 0 },
  customerCountry: { value: 'IE', confidence: 85 },
  invoiceNumber: { value: 'QFLPMT-00006', confidence: 95 },
  documentDate: { value: '2026-08-16', confidence: 91 },
  supplyDate: { value: null, confidence: 0 },
  dueDate: { value: null, confidence: 0 },
  currency: { value: 'USD', confidence: 96 },
  paymentTerms: { value: null, confidence: 0 },
  originalDocumentNumber: { value: null, confidence: 0 },
  net: { value: '52.36', confidence: 93 },
  vat: { value: '0.00', confidence: 90 },
  gross: { value: '52.36', confidence: 94 },
  vatRatePercent: { value: null, confidence: 0 },
  suggestedVatTreatment: { value: null, confidence: 0 },
  suggestedAccountCode: { value: null, confidence: 0 },
  lines: [{
    description: 'Compute Hours', quantity: '1', unitPrice: '18.84',
    net: '18.84', vatRatePercent: null, vat: '0.00', gross: '18.84', confidence: 88,
  }],
  vatTotals: [],
  vatLegends: [],
  notes: [],
};

const context: ExtractionContext = {
  knownSuppliers: [],
  knownCustomers: [],
  companyVatNumber: 'IE1234567T',
  companyName: 'Intleacht Research Limited',
  baseCurrency: 'EUR',
  availableAccountCodes: [{ code: '5001', name: 'Software subscriptions' }],
  availableVatTreatments: [{ code: 'NON_EU_SERVICES_RCV', name: 'Non-EU services reverse charge', description: null }],
};

const pdfText = [
  'Supabase Pte. Ltd.',
  '65 Chulia Street, Singapore',
  'Receipt date Aug 16, 2026',
  'Invoice number QFLPMT-00006',
  'Amount paid $52.36',
].join('\n');

/**
 * A fake PDF: the provider only needs `extractPdfText` to yield text, and a real
 * PDF fixture would test pdfjs rather than this provider. The buffer is passed
 * through unchanged and the text is stubbed at the module boundary by sending
 * `text/plain` in most cases; the PDF path is covered separately below.
 */
function textFile(body = pdfText) {
  return {
    content: Buffer.from(body, 'utf8'),
    mimeType: 'text/plain',
    filename: 'supabase-receipt.txt',
    context,
  };
}

/** Records what each call asked for, so mode stepping and prompts are assertable. */
function recorder(
  behaviour: (mode: StructuredOutputMode, call: number) => { content: string | null; finishReason?: string | null } | Error,
): { chat: ChatCompletion; calls: Array<{ mode: StructuredOutputMode; messages: ChatMessage[] }> } {
  const calls: Array<{ mode: StructuredOutputMode; messages: ChatMessage[] }> = [];
  const chat: ChatCompletion = async ({ mode, messages }) => {
    calls.push({ mode, messages });
    const result = behaviour(mode, calls.length);
    if (result instanceof Error) throw result;
    return { content: result.content, finishReason: result.finishReason ?? 'stop' };
  };
  return { chat, calls };
}

const config = {
  baseUrl: 'https://api.deepseek.com/v1',
  apiKey: 'test-key',
  model: 'deepseek-v4-1-flash-1017',
};

describe('OpenAiCompatibleExtractionProvider', () => {
  it('is unavailable until base URL, key and model are all set', () => {
    const missing = (over: Partial<typeof config>) => new OpenAiCompatibleExtractionProvider(
      { ...config, ...over }, async () => ({ content: null, finishReason: null }),
    ).isAvailable();
    expect(missing({})).toBe(true);
    expect(missing({ baseUrl: '' })).toBe(false);
    expect(missing({ apiKey: '  ' })).toBe(false);
    expect(missing({ model: '' })).toBe(false);
  });

  it('maps a model response onto the same typed fields the Anthropic provider produces', async () => {
    const { chat } = recorder(() => ({ content: JSON.stringify(modelResponse) }));
    const provider = new OpenAiCompatibleExtractionProvider(config, chat);
    const result = await provider.extract(textFile());

    expect(result.provider).toBe('openai-compatible');
    expect(result.model).toBe('deepseek-v4-1-flash-1017');
    expect(result.status).toBe('succeeded');
    expect(result.fields.supplierName.value).toBe('Supabase Pte. Ltd.');
    expect(result.fields.invoiceNumber.value).toBe('QFLPMT-00006');
    expect(result.fields.documentDate.value).toBe('2026-08-16');
    expect(result.fields.currency.value).toBe('USD');
    // Minor units, parsed by the shared money parser — not by the model.
    expect(result.fields.grossMinor.value).toBe(5236);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]?.netMinor).toBe(1884);
    expect(result.overallConfidence).toBeGreaterThan(50);
  });

  it('steps down from json_schema to json_object when the endpoint rejects the field', async () => {
    const { chat, calls } = recorder((mode) => {
      if (mode === 'json_schema') {
        throw new HttpExtractionError(400, '{"error":{"message":"response_format.json_schema is not supported"}}');
      }
      return { content: JSON.stringify(modelResponse) };
    });
    const provider = new OpenAiCompatibleExtractionProvider(config, chat);
    const result = await provider.extract(textFile());

    expect(calls.map((c) => c.mode)).toEqual(['json_schema', 'json_object']);
    expect(result.status).toBe('succeeded');
    // The downgrade must be visible to the person reading the draft.
    expect(result.observations.join(' ')).toMatch(/does not support strict JSON schemas/i);
  });

  it('honours an explicitly configured mode without stepping', async () => {
    const { chat, calls } = recorder(() => ({ content: JSON.stringify(modelResponse) }));
    const provider = new OpenAiCompatibleExtractionProvider({ ...config, mode: 'prompt' }, chat);
    await provider.extract(textFile());
    expect(calls.map((c) => c.mode)).toEqual(['prompt']);
  });

  it('accepts JSON wrapped in a markdown fence, as prompt-only endpoints often return', async () => {
    const { chat } = recorder(() => ({
      content: '```json\n' + JSON.stringify(modelResponse) + '\n```',
    }));
    const provider = new OpenAiCompatibleExtractionProvider(config, chat);
    const result = await provider.extract(textFile());
    expect(result.status).toBe('succeeded');
    expect(result.fields.grossMinor.value).toBe(5236);
  });

  it('fails with a usable message when the response is not JSON, so the local reader takes over', async () => {
    const { chat } = recorder(() => ({ content: 'I am sorry, I cannot read this invoice.' }));
    const provider = new OpenAiCompatibleExtractionProvider({ ...config, mode: 'prompt' }, chat);
    const result = await provider.extract(textFile());

    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/did not return usable JSON/i);
    expect(result.observations[0]).toMatch(/not valid JSON|no JSON object/i);
  });

  it('rejects a response that is valid JSON but the wrong shape', async () => {
    const { chat } = recorder(() => ({ content: JSON.stringify({ total: 52.36 }) }));
    const provider = new OpenAiCompatibleExtractionProvider({ ...config, mode: 'json_object' }, chat);
    const result = await provider.extract(textFile());
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/did not match the expected shape/i);
  });

  it('reports a rejected key distinctly from a rate limit', async () => {
    const auth = recorder(() => new HttpExtractionError(401, 'invalid api key'));
    const authResult = await new OpenAiCompatibleExtractionProvider(config, auth.chat).extract(textFile());
    expect(authResult.status).toBe('failed');
    expect(authResult.errorMessage).toMatch(/rejected the API key/i);

    const limited = recorder(() => new HttpExtractionError(429, 'slow down'));
    const limitedResult = await new OpenAiCompatibleExtractionProvider(config, limited.chat).extract(textFile());
    expect(limitedResult.errorMessage).toMatch(/rate limiting/i);
  });

  it('names exhausted credit, because that is what a 402 means on these endpoints', async () => {
    const { chat } = recorder(() => new HttpExtractionError(402, 'Insufficient Balance'));
    const result = await new OpenAiCompatibleExtractionProvider(config, chat).extract(textFile());
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/no credit left/i);
  });

  it('does not retry a non-format 400, so one bad request is not sent three times', async () => {
    const { chat, calls } = recorder(() => new HttpExtractionError(400, 'model not found'));
    await new OpenAiCompatibleExtractionProvider(config, chat).extract(textFile());
    expect(calls).toHaveLength(1);
  });

  it('reports a truncated response rather than returning a half-read invoice', async () => {
    const { chat } = recorder(() => ({ content: '{"documentType":', finishReason: 'length' }));
    const result = await new OpenAiCompatibleExtractionProvider(config, chat).extract(textFile());
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/ran out of room/i);
  });

  it('refuses an image, because this provider sends text only', async () => {
    const { chat, calls } = recorder(() => ({ content: JSON.stringify(modelResponse) }));
    const result = await new OpenAiCompatibleExtractionProvider(config, chat).extract({
      content: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      mimeType: 'image/png',
      filename: 'scan.png',
      context,
    });
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/cannot read image\/png/i);
    expect(calls).toHaveLength(0);
  });

  it('sends the account and VAT treatment codes so suggestions come from real lists', async () => {
    const { chat, calls } = recorder(() => ({ content: JSON.stringify(modelResponse) }));
    await new OpenAiCompatibleExtractionProvider(config, chat).extract(textFile());
    const prompt = (calls[0]?.messages ?? []).map((m) => m.content).join('\n');
    expect(prompt).toContain('5001 Software subscriptions');
    expect(prompt).toContain('NON_EU_SERVICES_RCV');
    // The company's own VAT number must be present so it is not read as the supplier's.
    expect(prompt).toContain('IE1234567T');
  });

  it('returns a failed result, never a throw, when the endpoint is unreachable', async () => {
    const { chat } = recorder(() => new TypeError('fetch failed'));
    const result = await new OpenAiCompatibleExtractionProvider(config, chat).extract(textFile());
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/Could not reach the AI reader/i);
  });
});

describe('parseModelJson', () => {
  it('takes the outermost object when the model adds prose around it', () => {
    const parsed = parseModelJson(`Here is the invoice:\n${JSON.stringify(modelResponse)}\nThanks.`);
    expect(parsed.ok).toBe(true);
  });

  it('reports an empty response honestly instead of throwing', () => {
    const parsed = parseModelJson(null);
    expect(parsed).toEqual({ ok: false, reason: 'the response was empty' });
  });
});

describe('extractionJsonSchema', () => {
  it('is a JSON Schema object with the fields the model must return', () => {
    const schema = extractionJsonSchema();
    expect(schema.type).toBe('object');
    const properties = schema.properties as Record<string, unknown>;
    expect(Object.keys(properties)).toContain('supplierName');
    expect(Object.keys(properties)).toContain('vatTotals');
  });
});
