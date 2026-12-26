import { expect, it, vi } from 'vitest';
import { createClient, requestId, RequestError, VersionConflict } from './client';
import { parseStudent } from './student';
import type { Command, Payload } from './assessment';

function connection() {
  return vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: 'one', input_revision: 3 }));
}

it('题版、试卷、考点与自由测评精确映射根路径，创建时不注入额外参数', async () => {
  const send = connection();
  const api = createClient(send);
  await api.create('taxonomy', { id: 'n', name: '函数', subject: 'math', dimension: 'knowledge_point' });
  await api.create('questions', {
    id: 'q', subject: 'math', expected_version: 0, type: 'choice', stem: '一', answer: '二', tags: ['n'],
    figures: [{ scope: 'stem', panel_index: 1, carrier: 'svg', figure_kind: 'geometry',
      teacher_approved: true, evidence_page: 'AQ==', region_id: 'r', evidence_unit_id: 'u',
      segment_no: 0, bounds: [0,0,1,1], svg_content: '<svg/>' }],
  });
  await api.create('papers', {
    id: 'p', expected_version: 1, title: '试卷',
    slots: [{ id: 'a', revision_id: 'r', section_title: '一', display_no: '1.' }],
  });
  await api.create('assessments', {
    id: 'a', category: 'homework', term_id: 't', scope_id: 'scope',
    delivery_mode: 'teacher_upload', binding_mode: 'free', scoring_mode: 'mastery_only',
    items: [{ id: 'one', stem: '题干', leaves: [{ id: 'leaf', standard: '依据' }] }],
  });
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    '/api/vnext/taxonomy', '/api/vnext/questions', '/api/vnext/papers', '/api/vnext/assessments',
  ]);
  for (const [, init] of send.mock.calls) expect(init?.body).not.toContain('request_id');
});

it('所有变更命令使用限定字段，并允许指定相同请求号安全重试', async () => {
  const send = connection();
  const api = createClient(send).assessment('试卷 1');
  const target = { attempt_id: 'a', scoring_leaf_id: 'l', run_id: 'r', reason: '核对', expected_version: 2 };
  const score = { ...target, outcome: 'correct', earned_units: null } as const;
  const release = { participant_id: 'p', attempt_id: 'a', input_revision: 4, expected_return_no: 1 };
  const payloads: { [K in Command]: Payload<K> } = {
    grades: score, proposals: score, undo: target, return: release, withdraw: release,
    visibility: { show_answers: false },
    drills: { origin_event_id: 'evt', drill_attempt: 2, mastered: true },
    collection: { state: 'sealed', input_revision: 3 },
    participants: { participant_id: 'p', label: '同名' },
    submissions: { participant_id: 'p', pages: ['AQ=='] },
    claim: { participant_id: 'p', attempt_id: 'a', student_id: 's' },
    decisions: { card_id: 'c', expected_version: 1, option_key: 'confirm' },
  };
  for (const name of Object.keys(payloads) as Command[]) {
    if (name === 'decisions') send.mockResolvedValueOnce(Response.json({ input_revision: 9, card_id: 'c', state: 'resolved' }));
    const extra = { ...payloads[name], patch: 'forged' };
    await api.command(name, extra, 'fixed');
    const [url, init] = send.mock.calls.at(-1) ?? [];
    expect(url).toBe('/api/vnext/assessments/' + encodeURIComponent('试卷 1') + '/' + name);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ ...payloads[name], request_id: 'fixed' });
  }
  expect(requestId()).not.toBe(requestId());
});

it('错误分型、空队列缺字段和损坏回执均不冒充成功', async () => {
  const send = connection();
  const api = createClient(send).assessment('abc');
  send.mockResolvedValueOnce(new Response('secret error', { status: 409 }));
  await expect(api.workspace()).rejects.toBeInstanceOf(VersionConflict);
  send.mockResolvedValueOnce(new Response('secret', { status: 403 }));
  await expect(api.feedback()).rejects.toBeInstanceOf(RequestError);
  send.mockResolvedValueOnce(Response.json({ cards: null }));
  await expect(api.workspace()).rejects.toThrow();
  await expect(api.command('decisions', { card_id: 'c', expected_version: 1, option_key: 'bind' })).rejects.toThrow();
  await expect(api.evidence('p')).rejects.toThrow();
  expect(() => createClient(send).assessment('..')).toThrow();
});

it('学生反馈和季度错题递归白名单，关闭答案后清除已展示数据', async () => {
  const secret = { answer: 'PRIVATE_ANSWER', analysis: 'PRIVATE_ANALYSIS', rubric: 'PRIVATE_RUBRIC', comment: 'PRIVATE_COMMENT' };
  const body = {
    participant_id: 'p', attempt_id: 'a', return_no: 1, ...secret,
    items: [{ id: 'q', stem: '题干', ...secret,
      parts: [{ id: 'part', stem: '小问', option_media_mode: 'text_only', ...secret }],
      options: [{ key: 'A', text: '文字', ...secret }],
      figures: [{ scope: 'stem', panel_index: 1, svg: null, png: null, ...secret }],
    }],
    results: [{ item_id: 'q', leaf_id: 'l', outcome: 'partial', earned_units: null, ...secret }],
    mistakes: [{ item_id: 'q', mistake_id: 'm', event_id: 'e', term_id: 't', wrong_count: 2,
      last_wrong_at: '2026-12-26T12:00:00Z', mastered: false, ...secret }],
  };
  const send = vi.fn<typeof fetch>(async () => Response.json(body));
  const api = createClient(send).assessment('a');
  const visible = await api.feedback(true);
  expect(visible.items[0].answer).toBe('PRIVATE_ANSWER');
  expect(JSON.stringify(visible)).not.toContain('PRIVATE_RUBRIC');
  const hidden = parseStudent(visible, 'feedback', false);
  expect(JSON.stringify(hidden)).not.toContain('PRIVATE');
  expect(hidden.mistakes[0].wrong_count).toBe(2);
  expect(JSON.stringify(await api.assignment())).not.toContain('PRIVATE');
  expect(JSON.stringify(await api.feedback())).not.toContain('PRIVATE');
  expect(send.mock.calls.every(([, options]) => options?.cache === 'no-store')).toBe(true);
});

it('绑定卷可由服务端冻结题单，自由测评拒绝缺题干或捏造分值', async () => {
  const send = connection();
  const api = createClient(send);
  const common = {
    id: 'a', category: 'homework', term_id: 't', scope_id: 'scope',
    delivery_mode: 'online_submit', scoring_mode: 'mastery_only',
  } as const;
  await api.create('assessments', { ...common, binding_mode: 'bound_paper', paper_revision_id: 'p' });
  await expect(api.create('assessments', { ...common, binding_mode: 'free', items: [{
    id: 'x', stem: '题干', leaves: [{ id: 'l', standard: '依据', max_units: 500 }],
  }] })).rejects.toThrow();
  await expect(api.create('assessments', { ...common, binding_mode: 'free', items: [{
    id: 'x', stem: '', leaves: [{ id: 'l', standard: '依据' }],
  }] })).rejects.toThrow();
  await expect(api.assessment('a').command('visibility', { show_answers: false }, ' ')).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
});

it('拒绝跨域选项和沿用旧编号的恢复回执', async () => {
  const send = connection();
  const api = createClient(send).assessment('exam');
  const input = { card_id: 'first', expected_version: 1 };
  send.mockResolvedValueOnce(Response.json({
    input_revision: 7, collection_state: 'sealed', report_state: 'dirty', participants: [],
    cards: [{ ...input, kind: 'whole', participant_id: 'p', state: 'pending', options: ['bind'] }],
  }));
  await expect(api.workspace()).rejects.toThrow();
  send.mockResolvedValueOnce(Response.json({ input_revision: 8, card_id: 'first', state: 'pending' }));
  await expect(api.command('decisions', { ...input, option_key: 'resume' })).rejects.toThrow();
});
