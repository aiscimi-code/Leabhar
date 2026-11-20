import { z } from 'zod';
import {
  type ExtractionProvider, type ExtractionResult, type ExtractionContext,
  emptyFields, overallConfidence,
} from './types';
import { extractPdfText } from './pdfText';
import {
  InvoiceExtractionSchema,
  mapExtraction,
  type InvoiceExtraction,
} from './anthropicProvider';

/**
 * Optional provider for any OpenAI-compatible chat-completions endpoint (issue
 * #785): Mistral, DeepSeek, OpenAI, Groq, Together, OpenRouter, xAI, or a model
 * running locally on Ollama, LM Studio, vLLM or LiteLLM.
 *
 * The contract is deliberately the same as the Anthropic provider's, so a
 * document read here produces identical `ExtractionResult` shapes and goes
 * through the same mapping, parsing and fallback code. Only the transport and
 * the way structured output is requested differ:
 *
 *  - OpenAI-compatible servers disagree about structured output. There are
 *    three modes, in descending order of trust: a strict JSON schema
 *    (`response_format: json_schema`), a loose JSON mode
 *    (`response_format: json_object`), and prompt-only. `mode: 'auto'` starts
 *    at the strictest the endpoint is asked for and steps down on a 400 that
 *    names the field, so a server that rejects `json_schema` still works.
 *  - Nothing is trusted because it parsed. Every amount, rate and date is
 *    re-parsed by the same deterministic parsers the rest of the system uses,
 *    and arithmetic is never delegated to the model — the same README §50 and
 *    §3 guarantees the Anthropic provider carries.
 *
 * Results are suggestions. They are written as a draft and a person confirms
 * every document before anything uses it (issue #202).
 */

/** How structured output is requested of the endpoint. */
export type StructuredOutputMode = 'json_schema' | 'json_object' | 'prompt';

export interface OpenAiCompatibleConfig {
  /** e.g. https://api.deepseek.com/v1 — the `/chat/completions` path is appended. */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Defaults to 'auto': try a strict schema, step down to JSON mode, then prompt-only. */
  mode?: StructuredOutputMode | 'auto';
  /** Per-request timeout. A stalled endpoint must not hold a bookkeeping run open. */
  timeoutMs?: number;
}

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

/** The single HTTP call this provider makes; injectable so mapping is testable without a network. */
export type ChatCompletion = (request: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  mode: StructuredOutputMode;
  schema: unknown;
  timeoutMs: number;
}) => Promise<{ content: string | null; finishReason: string | null }>;

/** The JSON shape every endpoint must return, derived from the shared schema. */
export function extractionJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(InvoiceExtractionSchema, { io: 'input' }) as Record<string, unknown>;
}

/**
 * Streaming is not used and no retry is attempted here: the extraction service
 * already owns retry-with-fallback across providers, and a second retry layer
 * would multiply requests against a paid endpoint without adding information.
 */
export function httpChatCompletion(fetchImpl: typeof fetch = fetch): ChatCompletion {
  return async ({ baseUrl, apiKey, model, messages, mode, schema, timeoutMs }) => {
    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: 0,
      max_tokens: 8192,
    };

    if (mode === 'json_schema') {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: 'invoice_extraction', schema, strict: true },
      };
    } else if (mode === 'json_object') {
      body.response_format = { type: 'json_object' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new HttpExtractionError(response.status, detail);
      }

      const payload = await response.json() as {
        choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
      };
      const choice = payload.choices?.[0];
      return { content: choice?.message?.content ?? null, finishReason: choice?.finish_reason ?? null };
    } finally {
      clearTimeout(timer);
    }
  };
}

/** A non-2xx answer, carrying the status so the caller can classify it. */
export class HttpExtractionError extends Error {
  constructor(readonly status: number, readonly detail: string) {
    super(`Endpoint returned ${status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
    this.name = 'HttpExtractionError';
  }

  /** True when the endpoint rejected the structured-output field rather than the request. */
  get isStructuredOutputRejection(): boolean {
    return this.status === 400
      && /response_format|json_schema|json_object|structured/i.test(this.detail);
  }
}

/**
 * A 400 that names `response_format` means the server wants a different
 * structured-output mode, not that the document is unreadable: step down and
 * try again. Any other error is reported as a failure so the local reader runs.
 */
const MODE_LADDER: StructuredOutputMode[] = ['json_schema', 'json_object', 'prompt'];

export class OpenAiCompatibleExtractionProvider implements ExtractionProvider {
  readonly name = 'openai-compatible';
  readonly version = '1.0.0';
  readonly model: string;

  constructor(
    private readonly config: OpenAiCompatibleConfig,
    private readonly chat: ChatCompletion = httpChatCompletion(),
  ) {
    this.model = config.model;
  }

  isAvailable(): boolean {
    return this.config.baseUrl.trim().length > 0
      && this.config.apiKey.trim().length > 0
      && this.config.model.trim().length > 0;
  }

  async extract(params: {
    content: Buffer; mimeType: string; filename: string; context: ExtractionContext;
  }): Promise<ExtractionResult> {
    const started = Date.now();

    if (!this.isAvailable()) {
      return failure(this, started,
        'The AI reader is not configured: set EXTRACTION_BASE_URL, EXTRACTION_API_KEY '
          + 'and EXTRACTION_MODEL. The local reader is used instead.');
    }

    let text = '';
    let method: ExtractionResult['textExtractionMethod'] = 'none';

    if (params.mimeType === 'application/pdf') {
      try {
        text = await extractPdfText(params.content);
        method = 'pdf_text_layer';
      } catch {
        // A PDF with no readable text layer is a scan. This provider sends text
        // only, so a scan is honestly unreadable here rather than sent as bytes
        // to an endpoint that may not accept them.
        return failure(this, started,
          'This PDF has no text layer, so the configured AI reader cannot see it. '
            + 'Recognise the text on the review screen first, or read it on this computer.',
          '', 'none');
      }
    } else if (params.mimeType.startsWith('text/')) {
      text = params.content.toString('utf8');
      method = 'provided';
    } else {
      return failure(this, started,
        `The AI reader cannot read ${params.mimeType} files. Convert it to PDF or text.`);
    }

    if (text.trim().length < 20) {
      return failure(this, started,
        'There is too little text in this document to read reliably. '
          + 'Enter the figures by hand, or use a document with selectable text.',
        text, method);
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt(params.context) },
      { role: 'user', content: userPrompt(params.filename, text) },
    ];

    const modes: StructuredOutputMode[] = this.config.mode && this.config.mode !== 'auto'
      ? [this.config.mode]
      : MODE_LADDER;
    const timeoutMs = this.config.timeoutMs ?? 120_000;

    let lastError: string | null = null;
    for (let i = 0; i < modes.length; i += 1) {
      const mode = modes[i] as StructuredOutputMode;
      try {
        const { content, finishReason } = await this.chat({
          baseUrl: this.config.baseUrl,
          apiKey: this.config.apiKey,
          model: this.model,
          messages,
          mode,
          schema: extractionJsonSchema(),
          timeoutMs,
        });

        if (finishReason === 'length') {
          return failure(this, started,
            'The AI reader ran out of room before finishing this document. '
              + 'Try a model with a larger output limit, or read it on this computer.',
            text, method);
        }

        const parsed = parseModelJson(content);
        if (!parsed.ok) {
          // A server in 'prompt' mode that ignores the schema is the common
          // cause; the next rung is not available, so report it.
          lastError = parsed.reason;
          continue;
        }

        const { fields, lines, vatTotals, vatLegends, observations } = mapExtraction(parsed.value, params.context);
        const confidence = overallConfidence(fields);
        if (mode !== 'json_schema') {
          observations.unshift(
            `This endpoint does not support strict JSON schemas, so the ${mode === 'json_object' ? 'JSON-only' : 'prompt-only'} `
              + 'output was validated here instead. Check the values against the document.',
          );
        }

        return {
          provider: this.name,
          providerVersion: this.version,
          model: this.model,
          textExtractionMethod: method,
          extractedText: text,
          fields,
          lines,
          vatTotals,
          vatLegends,
          overallConfidence: confidence,
          status: confidence >= 50 ? 'succeeded' : 'partial',
          durationMs: Date.now() - started,
          observations,
        };
      } catch (error) {
        if (error instanceof HttpExtractionError) {
          if (error.isStructuredOutputRejection && i < modes.length - 1) {
            lastError = error.message;
            continue;
          }
          return failure(this, started, describeHttpError(error), text, method);
        }
        if ((error as Error).name === 'AbortError') {
          return failure(this, started,
            'The AI reader timed out. Try again, or read this document on this computer.', text, method);
        }
        return failure(this, started,
          `Could not reach the AI reader at ${this.config.baseUrl}: ${(error as Error).message}`,
          text, method);
      }
    }

    return failure(this, started,
      `The AI reader did not return usable JSON${lastError ? `: ${lastError}` : ''}. `
        + 'The document was not read; it has been left for you to enter.',
      text, method);
  }
}

function describeHttpError(error: HttpExtractionError): string {
  if (error.status === 401 || error.status === 403) {
    return 'The AI reader rejected the API key. Check EXTRACTION_API_KEY.';
  }
  if (error.status === 429) {
    return 'The AI reader is rate limiting requests. Try again shortly.';
  }
  if (error.status === 402) {
    return 'The AI reader account has no credit left. Top it up, or read documents on this computer.';
  }
  return `The AI reader returned ${error.status}. `
    + 'Check the base URL, model name and key, or read this document on this computer.';
}

/** Models wrap JSON in prose or fences; take the outermost object and only accept a full parse. */
export function parseModelJson(content: string | null):
  { ok: true; value: InvoiceExtraction } | { ok: false; reason: string } {
  const trimmed = (content ?? '').trim();
  if (trimmed.length === 0) return { ok: false, reason: 'the response was empty' };

  const fenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start === -1 || end <= start) return { ok: false, reason: 'the response contained no JSON object' };

  let value: unknown;
  try {
    value = JSON.parse(fenced.slice(start, end + 1));
  } catch {
    return { ok: false, reason: 'the response was not valid JSON' };
  }

  const result = InvoiceExtractionSchema.safeParse(value);
  if (!result.success) {
    const first = result.error.issues[0];
    const where = first ? `${first.path.join('.') || 'root'}: ${first.message}` : 'unknown field';
    return {
      ok: false,
      reason: `the response did not match the expected shape (${where})`,
    };
  }
  return { ok: true, value: result.data };
}

function failure(
  provider: ExtractionProvider, started: number, message: string,
  text = '', method: ExtractionResult['textExtractionMethod'] = 'none',
): ExtractionResult {
  return {
    provider: provider.name, providerVersion: provider.version,
    textExtractionMethod: method, extractedText: text,
    fields: emptyFields(), lines: [], vatTotals: [], vatLegends: [], overallConfidence: 0,
    status: 'failed', errorMessage: message, durationMs: Date.now() - started,
    observations: [message],
  };
}

/**
 * Deliberately the same instructions as the Anthropic provider: the reader's
 * judgement should not change with the vendor, and a document read by two
 * configured providers must produce comparable drafts.
 */
function systemPrompt(context: ExtractionContext): string {
  const indent = '  ';
  return [
    'You extract structured data from invoices, receipts and credit notes for an Irish',
    'company’s bookkeeping system. You are a reading aid, not an accountant: every',
    'value you return is shown to a person beside the document, to check and confirm.',
    '',
    'Rules:',
    '1. Report only what is PRINTED on the document. Never calculate a figure that',
    '   is not there, and never correct one that looks wrong. If the document’s own',
    '   arithmetic is inconsistent, report the printed figures and say so in "notes".',
    '2. If a value is not present, return null for it. Never guess to be helpful.',
    '3. Give each value an honest confidence from 0 to 100. Use a low number when',
    '   you are unsure: an unsure value that says so is far more useful than a',
    '   confident one that is wrong.',
    '4. Amounts are decimal strings exactly as printed, e.g. "1234.56". Do not',
    '   convert currencies or round. VAT rates are percentages as strings, e.g. "13.5".',
    '5. Dates are YYYY-MM-DD. If the document uses an ambiguous numeric format,',
    '   read it day-first (European) and lower your confidence.',
    '6. "lines": every goods or services line, in order, with the columns the',
    '   document prints for it (null where a column is not printed). Totals, VAT',
    '   summary rows, payment details and headings are not lines.',
    '7. "vatTotals": the VAT analysis per rate, as printed (one entry per rate band).',
    '8. "vatLegends": any wording about VAT treatment, verbatim — reverse charge,',
    '   Article 44/196/138, intra-Community supply, exempt, zero-rated, margin',
    '   scheme, outside the scope, postponed accounting, in any language.',
    '9. "documentType": one of supplier_invoice, sales_invoice, receipt, credit_note,',
    '   proforma, sales_record, bank_statement, contract, tax_document,',
    '   grant_document, payroll_document, company_document, other.',
    '10. Countries are ISO 3166 two-letter codes (IE, DE, GB, US …).',
    '',
    `The company using this system is "${context.companyName}"`
      + (context.companyVatNumber ? ` with VAT number ${context.companyVatNumber}.` : '.'),
    'On a purchase it is the customer; on its own sales invoice it is the supplier.',
    'Never report its name or VAT number as the other party’s.',
    '',
    'For "suggestedVatTreatment" and "suggestedAccountCode", use only a code from these',
    'lists, or null. They are suggestions for the person to accept or change.',
    'Account codes:',
    ...context.availableAccountCodes.map((a) => `${indent}${a.code} ${a.name}`),
    'VAT treatment codes:',
    ...context.availableVatTreatments.map((t) => `${indent}${t.code} ${t.name}`),
  ].join('\n');
}

function userPrompt(filename: string, text: string): string {
  const schema = JSON.stringify(extractionJsonSchema());
  return [
    `Filename: ${filename}`,
    '',
    'Return one JSON object and nothing else, matching this JSON Schema:',
    schema,
    '',
    'Document text:',
    '',
    text,
  ].join('\n');
}
