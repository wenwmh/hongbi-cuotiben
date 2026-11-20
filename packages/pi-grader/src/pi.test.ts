import { createServer, type ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import {
  gradeSubmission,
  regradeSingleQuestion,
  extractPaper,
  paperTex,
  paperMarkdown,
  modelClient,
  embedText,
  windows,
  extractJsonFallback,
} from './index.js';
import type { AskModel, ModelConfig } from './index.js';

const pages = (n: number) => Array.from({ length: n }, (_, i) => ({ page: i + 1, data: 'aW1n' }));
const row = (p: number) => ({
  question_no: String(p),
  page: p,
  score: 1,
  max_score: 1,
  needs_review: false,
  verdict: 'correct',
  student_answer_latex: '1',
  comment: '',
  wrong_excerpt_latex: 'not needed',
});

/** 构造真实 OpenAI Chat Completions SSE 响应（供 Pi SDK 原生流式解析） */
function sendOpenAISse(
  res: ServerResponse,
  opts: {
    toolCalls?: Array<{ id: string; name: string; args: unknown }>;
    text?: string;
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  },
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const write = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
  const base = { id: 'cmpl-test', object: 'chat.completion.chunk', created: 1, model: 'fixture' };

  if (opts.toolCalls?.length) {
    opts.toolCalls.forEach((tc, index) => {
      write({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index,
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
    });
    write({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: opts.usage,
    });
  } else {
    write({
      ...base,
      choices: [{ index: 0, delta: { role: 'assistant', content: opts.text ?? '' }, finish_reason: null }],
    });
    write({
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: opts.usage,
    });
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

it('grades <=8 pages once; merges >8-page windows by normalized question number', async () => {
  const ask: AskModel = vi.fn<AskModel>(async (r) => {
    expect(r.system).toContain('评分标准');
    expect(r.references).toHaveLength(1);
    return { results: r.pages.map((p) => ({ ...row(p.page), extraIgnoredField: 0.99 })) };
  });
  const input = { ask, referenceText: '评分标准', pages: pages(8), references: pages(1) };
  expect(await gradeSubmission(input)).toHaveLength(8);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(windows(pages(12)).map((ps) => ps.map((p) => p.page))).toEqual([
    [1, 2, 3, 4, 5, 6],
    [6, 7, 8, 9, 10, 11],
    [11, 12],
  ]);
  const grades = await gradeSubmission({ ...input, pages: pages(12) });
  expect(grades).toHaveLength(12);
  expect(ask).toHaveBeenCalledTimes(4);
  expect(grades[0].wrongExcerptLatex).toBeNull();
});

it('checks standard scores after merging windows, handles negative scores, and scans all pages for unlocalized regrade', async () => {
  const questions = ['1', '2'].map((no) => ({
    no,
    stemLatex: 'x',
    answerLatex: '',
    analysisLatex: '',
    maxScore: 5,
  }));
  const ask: AskModel = async ({ pages: p }) => ({
    results: p[0].page === 1 ? [] : [{ ...row(8), question_no: '１', score: 6, max_score: 5 }],
  });
  const input = { pages: pages(9), questions, ask };
  const review = { score: null, verdict: 'review', status: 'needs_review', maxScore: 5 };
  expect(await gradeSubmission(input)).toMatchObject([
    { ...review, questionNo: '１' },
    { ...review, questionNo: '2' },
  ]);

  // 负分不打挂整卷，而是温柔标为待核
  const neg = await gradeSubmission({
    pages: pages(4),
    questions: [questions[0]],
    ask: async () => ({ results: [{ ...row(1), score: -1, max_score: 5 }] }),
  });
  expect(neg).toMatchObject([{ questionNo: '1', ...review }]);

  // 漏题未定位重批（pageKnown: false）扫描全卷页图并命中第 4 页
  const seenPages: number[][] = [];
  const regraded = await regradeSingleQuestion(
    {
      pages: pages(4),
      questions: [questions[0]],
      ask: async ({ pages: chunk }) => {
        seenPages.push(chunk.map((p) => p.page));
        return { results: [{ ...row(4), question_no: '第1题', score: 5, max_score: 5 }] };
      },
    },
    { questionNo: '1', page: 1, pageKnown: false },
  );
  expect(seenPages[0]).toEqual([1, 2, 3, 4]);
  expect(regraded).toMatchObject({ questionNo: '1', page: 4, score: 5, status: 'ok' });
});

it('gracefully handles missing wrong_excerpt and out-of-window page numbers without failing the whole paper', async () => {
  const grades = await gradeSubmission({
    pages: pages(2),
    ask: async () => ({
      results: [
        {
          question_no: '3',
          page: 9,
          score: 0,
          max_score: 5,
          verdict: 'wrong',
          student_answer_latex: 'x=1',
          comment: '移项变号错误',
        },
      ],
    }),
  });
  expect(grades[0]).toMatchObject({
    questionNo: '3',
    page: 1,
    status: 'needs_review',
    wrongExcerptLatex: '移项变号错误',
  });
});

it('extracts fidelity fields leniently and exports safe diagrams and TikZ', async () => {
  const [q] = await extractPaper({
    pages: pages(1),
    ask: async () => ({
      questions: [
        {
          no: '19(1)',
          stemLatex: '计算 $x^2$',
          figureSvg: '<svg viewBox="0 0 10 10"><script>x</script><path d="M0 0"/></svg>',
          figureTikz: '\\begin{tikzpicture}\\draw (0,0)--(1,0);\\end{tikzpicture}',
          knowledgePoints: ['函数'],
          extraModelHint: 'ignored safely',
        },
      ],
    }),
  });
  expect(q.figureSvg).not.toContain('script');
  expect(q.normalizedText).toContain('函数');
  expect(paperTex('A & B', [q])).toContain('\\begin{tikzpicture}');
  expect(paperMarkdown('A', [q])).toContain(q.figureSvg);
});

it('runs real @earendil-works/pi-coding-agent session over HTTP SSE with tool calls and self-correction on submit_result', async () => {
  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    if (req.url?.endsWith('/embeddings')) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: [{ embedding: Array(1536).fill(1) }] }));
    }
    requests.push(body);
    const turn = requests.length;
    if (turn === 1) {
      // Round 1: Pi 调用无状态工具 verify_math
      sendOpenAISse(res, {
        toolCalls: [{ id: 'call_math_1', name: 'verify_math', args: { student_latex: 'x', reference_latex: 'x' } }],
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
      });
    } else if (turn === 2) {
      // Round 2: 故意提交不合法的 submit_result（空数组），验证 Pi 收到工具错误后自动纠错而不崩溃
      sendOpenAISse(res, {
        toolCalls: [{ id: 'call_bad_submit', name: 'submit_result', args: { results: [] } }],
        usage: { prompt_tokens: 60, completion_tokens: 15, total_tokens: 75 },
      });
    } else {
      // Round 3: Pi 看到校验反馈后自我修正，重新调用 submit_result 提交合法结果
      sendOpenAISse(res, {
        toolCalls: [{ id: 'call_ok_submit', name: 'submit_result', args: { results: [row(1)] } }],
        usage: { prompt_tokens: 70, completion_tokens: 25, total_tokens: 95 },
      });
    }
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing port');

  const c: ModelConfig = {
    baseUrl: 'http://127.0.0.1:' + addr.port,
    provider: 'test',
    model: 'fixture',
    key: 'fixture-key',
    admin: true,
    api: 'openai-completions',
    inputCost: 0,
    outputCost: 0,
  };

  try {
    const verify = vi.fn(async () => ({
      equivalent: true,
      simplified_student: 'x',
      simplified_reference: 'x',
    }));
    const grades = await gradeSubmission({
      pages: pages(1),
      ask: modelClient(c),
      tools: {
        readPage: async () => Buffer.alloc(0),
        py: { equivalence: verify, sympy: async () => ({ stdout: '', values: {} }) },
      },
    });

    expect(verify).toHaveBeenCalledOnce();
    expect(requests.length).toBe(3);
    expect(grades).toHaveLength(1);
    expect(grades[0]).toMatchObject({ questionNo: '1', score: 1, status: 'ok' });
    expect(grades[0].aiMeta).toMatchObject({
      model: 'fixture',
      inputTokens: 180,
      outputTokens: 60,
      toolCalls: [{ tool: 'verify_math' }],
    });

    // extractJsonFallback 能从带客套话的回复中抽出 JSON
    expect(extractJsonFallback('好的，批改结果如下：\n```json\n{"ok":true}\n```\n完成！')).toEqual({ ok: true });

    // Embedding 独立于主协议（即使主协议是 anthropic-messages 只要配了 embeddingModel 也可用）
    await expect(embedText(c, 'text')).rejects.toThrow('Embedding');
    expect(
      await embedText({ ...c, api: 'anthropic-messages', embeddingModel: 'fixture-emb' }, 'text'),
    ).toHaveLength(1536);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
