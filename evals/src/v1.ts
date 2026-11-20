import { createRequire } from 'node:module';
import { bbox, z } from '@hongbi/schema';
import { providerJSON } from '@hongbi/grading-core';
import type { ModelConfig, GradedQuestion } from '@hongbi/pi-grader';
import type { template } from './index.js';
type Question = z.output<typeof template>['questions'][number];
type Image = { mimeType: 'image/jpeg'; data: string };
const require = createRequire(import.meta.url);
// Reuse the frozen v1 baseline prompts, identity validation and independent-read guard.
const Scan = require('../v1-baseline/exam-scan.js'),
  Reading = require('../v1-baseline/exam-reading.js'),
  Grade = require('../v1-baseline/exam-grade.js'),
  Objective = require('../v1-baseline/exam-objective.js');
export type V1Ask = (name: string, prompt: string, images: Image[]) => Promise<unknown>;
export function v1Endpoint(c: ModelConfig): V1Ask {
  return async (_name, prompt, images) => {
    if (c.api !== 'openai-completions')
      throw new Error('Baseline v0 endpoint uses OpenAI-compatible chat/completions');
    const raw = z
      .object({
        choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1),
        usage: z.unknown().optional(),
      })
      .parse(
        await providerJSON(c.baseUrl, 'chat/completions', {
          admin: c.admin,
          headers: { Authorization: 'Bearer ' + c.key },
          body: {
            model: c.model,
            max_tokens: 4096,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  ...images.map((i) => ({
                    type: 'image_url',
                    image_url: { url: `data:${i.mimeType};base64,${i.data}` },
                  })),
                ],
              },
            ],
          },
        }),
      );
    return JSON.parse(raw.choices[0].message.content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  };
}
export async function runV1(questions: Question[], pages: Image[], ask: V1Ask): Promise<GradedQuestion[]> {
  const predictions: GradedQuestion[] = [],
    regions: { no: string; boxes: { page: number; box: z.infer<typeof bbox> }[] }[] = [];
  const section = (q: Question) =>
    q.section ??
    { choice: '选择题', boolean: '判断题', short_math: '填空题', written: '解答题', drawing: '作图题' }[
      q.kind
    ];
  for (let i = 0; i < pages.length; i++) {
    const page = i + 1,
      ctx = page === 1 ? [{ n: 1 }] : [{ n: page - 1 }, { n: page }];
    const out = await ask(
      'scan:' + page,
      Scan.prompt(page, ctx, {}, page === 1 ? 'scan' : 'context'),
      pages.slice(Math.max(0, i - 1), i + 1),
    );
    for (const row of Scan.normalize(out).questions) {
      const box = bbox.safeParse(row.box);
      if (!box.success) continue;
      const prior =
        row.continuation === true
          ? regions.filter((g) => g.no === row.no && g.boxes.at(-1)?.page === page - 1)
          : [];
      if (prior.length === 1) prior[0].boxes.push({ page, box: box.data });
      else regions.push({ no: row.no, boxes: [{ page, box: box.data }] });
    }
  }
  for (const { no, boxes } of regions) {
    const q = questions.find((q) => q.no === no);
    if (!q) continue;
    const all = [...new Set(boxes.map((b) => b.page))],
      views = all.map((p) => pages[p - 1]);
    const answer = (name: string, prompt: string, images = views) => ask(name + ':' + no, prompt, images);
    const old = {
      id: q.id,
      no,
      section: section(q),
      group: q.group,
      question: q.stem,
      regions: boxes.map((b) => ({ ...b, box: b.box.map((x) => x / 1000) })),
    };
    const template = {
      entries: [
        {
          no,
          section: old.section,
          group: old.group,
          max: q.maxScore,
          question: q.stem,
          answer: q.referenceAnswer,
          criteria: q.rubric.map((r) => r.description).join('；'),
        },
      ],
    };
    const job = {
      questions: [old],
      pages: all.map((n) => ({ n })),
      mode: Objective.standard(template, old) ? 'objective' : 'direct',
    };
    const read = Reading.parse(job, await answer('read', Reading.prompt(job))),
      r = read.get(q.id);
    let row = (
      await Objective.resolve(job, read, {
        template,
        compare: (prompt: string) => answer('compare', prompt, []),
      })
    )[0];
    if (!row)
      row = Grade.results(
        job,
        await answer('grade', Grade.prompt(job, { readings: read, key: JSON.stringify(template.entries) })),
      )[0];
    const v = row?.raw ? Reading.guard(old, row.raw, r, job.mode === 'direct') : null;
    const score = v?.report?.score,
      known =
        v &&
        v.verdict !== 'review' &&
        !r.issue &&
        score?.max === q.maxScore &&
        typeof score.earned === 'number' &&
        score.earned >= 0 &&
        score.earned <= q.maxScore;
    predictions.push({
      aiMeta: null,
      questionNo: no,
      page: all[0],
      anchorY: null,
      verdict: known ? v.verdict : 'review',
      score: known ? score.earned : null,
      maxScore: q.maxScore,
      status: known ? 'ok' : 'needs_review',
      studentAnswerLatex: r?.student_answer ?? '',
      comment: String(v?.explanation ?? ''),
      wrongExcerptLatex: known && v.verdict === 'correct' ? null : q.stem,
    });
  }
  return predictions;
}
