import { parseArgs } from 'node:util';
import { mkdir, readFile, readdir, lstat, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { z } from '@hongbi/schema';
import type { DraftStandardQuestion } from '@hongbi/schema';
import { PyToolsClient } from '@hongbi/grading-core';
import { modelClient } from '@hongbi/pi-grader';
import type { PageImage } from '@hongbi/pi-grader';
import { runV1, v1Endpoint } from './v1.js';
import {
  buildEvalProfileSummary,
  compareScorecards,
  evalProfileSchema,
  evaluate,
  formatComparisonMarkdown,
  groundTruth,
  manifest,
  prediction,
  runLiveEvalSubmission,
  split,
  template,
} from './index.js';
import type { Truth, Sample } from './index.js';

const { values: o } = parseArgs({
  options: {
    suite: { type: 'string', default: 'dev' },
    config: { type: 'string' },
    data: { type: 'string', default: 'eval-data' },
    output: { type: 'string', default: 'eval-runs' },
    baseline: { type: 'string' },
    'allow-holdout': { type: 'boolean' },
    'strict-gate': { type: 'boolean' },
  },
});
const suite = split.parse(o.suite);
if (suite === 'holdout' && !o['allow-holdout']) throw new Error('Holdout requires --allow-holdout');
if (!o.config)
  throw new Error(
    'Usage: pnpm eval --suite dev --config profile.json [--baseline eval-runs/.../scorecard.json]',
  );
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown;
const config = evalProfileSchema.parse(await json(o.config));
const root = await realpath(o.data);
const repo = await realpath(fileURLToPath(new URL('../..', import.meta.url)));
async function local(path: string) {
  const p = await realpath(path);
  if (!p.startsWith(root + sep)) throw new Error('Dataset asset outside dataset root');
  return p;
}
const m = manifest.parse(await json(await local(join(root, 'manifest.json'))));
if (config.mode !== 'predictions' && config.synthetic && m.dataset_kind === 'real')
  throw new Error('Synthetic profiles cannot be used with a real dataset');
const scopes: { exam: string; dir: string; truth: Truth }[] = [];
for (const exam of m.exams)
  for (const entry of exam.submissions.filter((s) => s.split === suite)) {
    const dir = await local(join(root, 'exams', exam.id, 'submissions', entry.id));
    const truth = groundTruth.parse(await json(await local(join(dir, 'ground_truth.json'))));
    if (truth.split !== entry.split || scopes.some((s) => s.truth.submission_id === truth.submission_id))
      throw new Error('Dataset identity or split conflict');
    scopes.push({ exam: exam.id, dir, truth });
  }
if (!scopes.length) throw new Error('No submissions in requested split');
// Validate both the requested location and its actual destination. Reject dangling symlinks.
async function prospective(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || path === dirname(path)) throw e;
    if (
      await lstat(path).then(
        () => true,
        (e) => {
          if (e.code !== 'ENOENT') throw e;
          return false;
        },
      )
    )
      throw new Error('--output contains a dangling symlink');
    return join(await prospective(dirname(path)), path.slice(dirname(path).length + 1));
  }
}
function checkOutput(path: string) {
  if (path === repo || (path.startsWith(repo + sep) && relative(repo, path).split(sep)[0] !== 'eval-runs'))
    throw new Error('--output must be outside the repository or under its private eval-runs directory');
}
const requestedOutput = resolve(o.output);
checkOutput(requestedOutput);
const outputRoot = await prospective(requestedOutput);
checkOutput(outputRoot);
async function inputs(dir: string) {
  if ((await readdir(dir)).includes('source.pdf'))
    return [{ file: join(dir, 'source.pdf'), mime: 'application/pdf' as const }];
  const pages = join(dir, 'pages');
  if (!(await stat(pages).catch(() => null))?.isDirectory()) return [];
  return (await readdir(await local(pages)))
    .filter((f) => /^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((f) => ({
      file: join(pages, f),
      mime: f.toLowerCase().endsWith('.png')
        ? ('image/png' as const)
        : f.toLowerCase().endsWith('.webp')
          ? ('image/webp' as const)
          : ('image/jpeg' as const),
    }));
}
const hash = createHash('sha256').update(JSON.stringify([m.version, m.dataset_kind, suite]));
async function asset(path: string) {
  const safe = await local(path);
  if (!(await stat(safe)).isFile() || (await stat(safe)).size > 32_000_000)
    throw new Error('Invalid or oversized dataset asset');
  return readFile(safe);
}
const templates = new Map<string, z.output<typeof template>>();
for (const x of scopes) {
  hash.update(JSON.stringify([x.exam, x.truth]));
  const path = join(root, 'exams', x.exam, 'template.json');
  if (!templates.has(x.exam) && (await stat(path).catch(() => null))) {
    const data = await asset(path);
    const parsed = template.parse(JSON.parse(data.toString()));
    templates.set(x.exam, parsed);
    hash.update(data);
    for (const id of [...new Set(parsed.questions.flatMap((q) => q.referenceAssets))].sort())
      hash.update(await asset(join(root, 'exams', x.exam, 'reference', id + '.jpg')));
  }
  for (const f of await inputs(x.dir))
    hash.update(
      JSON.stringify([
        relative(root, f.file),
        createHash('sha256')
          .update(await asset(f.file))
          .digest('hex'),
      ]),
    );
}
const dataset_fingerprint = hash.digest('hex'),
  samples: Sample[] = [],
  py = config.pyUrl ? new PyToolsClient(config.pyUrl) : undefined;
if (config.mode === 'predictions') {
  const raw = await json(config.path);
  const rows = z
    .array(z.object({ submission_id: z.string(), predictions: z.array(prediction), durationMs: z.number() }))
    .parse(
      Array.isArray(raw)
        ? raw
        : z
            .object({ dataset_fingerprint: z.literal(dataset_fingerprint), predictions: z.unknown() })
            .parse(raw).predictions,
    );
  for (const x of scopes) {
    const row = rows.find((r) => r.submission_id === x.truth.submission_id);
    if (!row) throw new Error('Missing prediction');
    samples.push({ truth: x.truth, predictions: row.predictions, durationMs: row.durationMs });
  }
} else {
  const fixture =
    config.mode === 'v1-baseline-v0' && config.fixture
      ? z
          .record(z.string(), z.record(z.string(), z.object({ data: z.unknown() })))
          .parse(await json(config.fixture))
      : undefined;
  if (fixture && (!config.synthetic || m.dataset_kind !== 'synthetic'))
    throw new Error('Offline fixture requires synthetic profile');
  const key = process.env[config.apiKeyEnv];
  if (!fixture && !key) throw new Error('Missing configured model credential');
  const model = { ...config, key: key ?? '', admin: config.synthetic, provider: 'eval' };

  let recheckAsk = undefined;
  let recheckModelName = config.model;
  if (config.mode === 'live' && config.recheckMode === 'smart' && config.recheckModel) {
    const rcKey = process.env[config.recheckModel.apiKeyEnv];
    if (!rcKey) throw new Error(`Missing configured recheck model credential (${config.recheckModel.apiKeyEnv})`);
    recheckAsk = modelClient({
      ...config.recheckModel,
      key: rcKey,
      admin: config.synthetic,
      provider: 'eval-recheck',
    });
    recheckModelName = config.recheckModel.model;
  }

  // PR #3C：同场考试多份答卷在 solveBeforeGrade 下共享一次定锚标准，贴合生产批次共享定锚行为
  const examAnchorCache = new Map<string, DraftStandardQuestion[]>();
  const primaryAsk = config.mode === 'live' ? modelClient(model) : undefined;

  for (const x of scopes) {
    const start = Date.now(),
      previewPages: PageImage[] = [],
      fullPages: PageImage[] = [],
      fullBuffers: Buffer[] = [],
      references: PageImage[] = [];
    for (const file of await inputs(x.dir)) {
      for (const img of (await py!.render(await asset(file.file), file.mime)).pages) {
        const page = previewPages.length + 1;
        previewPages.push({ page, data: img.preview });
        fullPages.push({ page, data: img.full || img.preview });
        fullBuffers.push(Buffer.from(img.full || img.preview, 'base64'));
        if (page > 200) throw new Error('Too many pages');
      }
    }
    const useTemplateAssets = !(config.mode === 'live' && config.ignoreTemplate);
    const qs = useTemplateAssets ? (templates.get(x.exam)?.questions ?? []) : [];
    for (const id of new Set(qs.flatMap((q) => q.referenceAssets)))
      references.push({
        page: references.length + 1,
        data: (await asset(join(root, 'exams', x.exam, 'reference', id + '.jpg'))).toString('base64'),
      });
    let results;
    if (config.mode === 'live') {
      const ran = await runLiveEvalSubmission({
        ask: primaryAsk!,
        recheckAsk,
        recheckModelName,
        previewPages,
        fullPages,
        references,
        templateQuestions: qs,
        cachedAnchor: examAnchorCache.get(x.exam),
        highRes: config.highRes,
        promptTemplateId: config.promptTemplateId,
        promptBody: config.promptBody,
        instructions: config.instructions,
        useRubric: config.useRubric,
        solveBeforeGrade: config.solveBeforeGrade,
        ignoreTemplate: config.ignoreTemplate,
        recheckMode: config.recheckMode,
        tools: { py: py!, readPage: async (n: number) => fullBuffers[n - 1] },
      });
      if (ran.anchorQuestions) examAnchorCache.set(x.exam, ran.anchorQuestions);
      results = ran.predictions;
    } else {
      if (config.api !== 'openai-completions' && config.api !== 'anthropic-messages') {
        throw new Error('v1-baseline-v0 only supports openai-completions and anthropic-messages');
      }
      results = await runV1(
        qs,
        previewPages.map((p) => ({ ...p, mimeType: 'image/jpeg' })),
        fixture
          ? async (name) => fixture[x.truth.submission_id]?.[name]?.data
          : v1Endpoint({ ...model, api: config.api }),
      );
    }
    samples.push({ truth: x.truth, predictions: results, durationMs: Date.now() - start });
  }
}
const output = join(
  outputRoot,
  new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID().slice(0, 8),
);
await mkdir(output, { recursive: true, mode: 0o700 });
const identity = { dataset_fingerprint, split: suite, metrics_version: '3' },
  profile = buildEvalProfileSummary(config),
  result = evaluate(samples);
let regressed: string[] = [];
let comparison: ReturnType<typeof compareScorecards> | null = null;
if (o.baseline) {
  const b = z
    .object({
      dataset_fingerprint: z.literal(dataset_fingerprint),
      split: z.literal(suite),
      metrics_version: z.literal('3'),
      metrics: z.record(z.string(), z.unknown()).optional(),
      outcome: z.record(z.string(), z.enum(['ok', 'bad'])),
    })
    .parse(await json(o.baseline));
  comparison = compareScorecards(result, {
    metrics: b.metrics as Partial<typeof result.metrics> | undefined,
    outcome: b.outcome,
  });
  regressed = comparison.regressed;
}
const card = { ...identity, profile, ...result, regressed, ...(comparison ? { comparison } : {}) };
await writeFile(join(output, 'scorecard.json'), JSON.stringify(card, null, 2), { mode: 0o600 });
await writeFile(join(output, 'summary.md'), formatComparisonMarkdown(card), { mode: 0o600 });
await writeFile(
  join(output, 'predictions.json'),
  JSON.stringify({
    ...identity,
    profile,
    predictions: samples.map((s) => ({
      submission_id: s.truth.submission_id,
      predictions: s.predictions,
      durationMs: s.durationMs,
    })),
  }),
  { mode: 0o600 },
);
console.log('Scorecard:', join(output, 'scorecard.json'));
console.log('Summary:  ', join(output, 'summary.md'));
if (
  o['strict-gate'] &&
  (regressed.length ||
    result.metrics.extra ||
    result.metrics.duplicate ||
    Object.values(result.outcome).includes('bad'))
)
  process.exitCode = 2;
