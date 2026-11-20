/**
 * Live check (not part of the CI suite): reads a real invoice PDF through a
 * configured OpenAI-compatible endpoint and prints the extracted fields, so the
 * provider can be judged on a document rather than on a mock.
 *
 * Usage:
 *   EXTRACTION_BASE_URL=... EXTRACTION_API_KEY=... EXTRACTION_MODEL=... \
 *     npx tsx scripts/live-extraction-check.ts <file.pdf|file.txt>
 */
import { readFileSync } from 'node:fs';
import { OpenAiCompatibleExtractionProvider } from '../src/domain/extraction/openAiCompatibleProvider';
import type { ExtractionContext } from '../src/domain/extraction/types';

const path = process.argv[2];
if (!path) {
  console.error('Usage: live-extraction-check.ts <file>');
  process.exit(2);
}

const context: ExtractionContext = {
  knownSuppliers: [],
  knownCustomers: [],
  companyVatNumber: process.env.COMPANY_VAT_NUMBER ?? null,
  companyName: process.env.COMPANY_NAME ?? 'Intleacht Research Limited',
  baseCurrency: 'EUR',
  availableAccountCodes: [
    { code: '5001', name: 'Software subscriptions' },
    { code: '5002', name: 'Hosting and infrastructure' },
    { code: '6001', name: 'Professional fees' },
  ],
  availableVatTreatments: [
    { code: 'NON_EU_SERVICES_RCV', name: 'Non-EU services reverse charge', description: null },
    { code: 'IE_DOMESTIC_23', name: 'Irish domestic 23%', description: null },
  ],
};

const mimeType = path.endsWith('.pdf') ? 'application/pdf' : 'text/plain';

const provider = new OpenAiCompatibleExtractionProvider({
  baseUrl: process.env.EXTRACTION_BASE_URL ?? '',
  apiKey: process.env.EXTRACTION_API_KEY ?? '',
  model: process.env.EXTRACTION_MODEL ?? '',
  mode: 'auto',
  timeoutMs: 180_000,
});

const result = await provider.extract({
  content: readFileSync(path),
  mimeType,
  filename: path.split('/').pop() ?? 'document',
  context,
});

const summary = Object.fromEntries(
  Object.entries(result.fields)
    .filter(([, f]) => f.value !== null)
    .map(([k, f]) => [k, { value: f.value, confidence: f.confidence }]),
);

console.log(JSON.stringify({
  provider: result.provider,
  model: result.model,
  status: result.status,
  durationMs: result.durationMs,
  overallConfidence: result.overallConfidence,
  textExtractionMethod: result.textExtractionMethod,
  fields: summary,
  lines: result.lines.length,
  vatTotals: result.vatTotals.length,
  vatLegends: result.vatLegends,
  observations: result.observations,
  errorMessage: result.errorMessage,
}, null, 2));
