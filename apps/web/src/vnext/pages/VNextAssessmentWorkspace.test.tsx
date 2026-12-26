import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { createClient } from '../api/client';
import type { Report, Workspace } from '../api/assessment';
import { VNextAssessmentWorkspace } from './VNextAssessmentWorkspace';
import { ReportPaper } from './AnalysisReport';

function roster(): Workspace {
  return {
    input_revision: 4, collection_state: 'sealed', report_state: 'dirty', show_answers: true,
    leaves: [{ order_index: 1, item_id: 'x', scoring_leaf_id: 'leaf', standard: 'PRIVATE_RUBRIC', max_units: null }],
    participants: [{
      participant_id: 'p', student_id: 's', label: '学生甲', attempt_id: 'attempt', run_id: 'run', pages: [],
      state: 'graded', results: [{ scoring_leaf_id: 'leaf', version: 2, outcome: 'wrong', teacher_locked: true }],
    }],
    cards: [],
  };
}
function waiting(): Workspace {
  const data = roster();
  data.participants[0].state = 'awaiting_decision';
  data.cards.push({
    card_id: 'c', kind: 'score', expected_version: 1, scoring_leaf_id: 'leaf',
    state: 'pending', outcome: 'wrong', participant_id: 'p', page_ids: [],
    options: ['confirm','manual_review','request_evidence','defer'],
  });
  return data;
}

const report: Report = {
  input_revision: 4, scoring_mode: 'mastery_only', applicable: 4, correct_rate: 0.75, average_units: null,
  items: [{ assessment_item_id: 'x', order_index: 1, applicable: 4, correct_rate: 0.5 }],
  weak_tags: [{ node_id: 'geo.circle', display_name: '圆', people: 1, mistakes: 1 }, { node_id: 'geo.similar-triangles', display_name: '相似三角形', people: 2, mistakes: 3 }],
};

function mount(...responses: unknown[]) {
  const send = vi.fn<typeof fetch>(async () => {
    const next = responses.shift();
    return next instanceof Response ? next : Response.json(next);
  });
  const client = createClient(send).assessment('exam');
  const { container } = render(<MemoryRouter><VNextAssessmentWorkspace client={client} /></MemoryRouter>);
  return { send, container };
}
function budget() {
  expect(document.querySelectorAll('button,a,select,input').length).toBeLessThanOrEqual(7);
  expect(document.querySelectorAll('.vn-primary').length).toBeLessThanOrEqual(1);
}

it('裁决完成自动生成无分值报告，撤销使用已确认的新版本，外壳始终复用', async () => {
  const restored = roster();
  restored.participants[0].state = 'grading';
  restored.participants[0].results[0].outcome = 'ungraded';
  restored.participants[0].results[0].version = 3;
  const { send } = mount(waiting(),
    { input_revision: 4, card_id: 'c', id: 'r', state: 'resolved', version: 2 },
    roster(), report, { input_revision: 5, version: 3 }, restored);
  const nav = screen.getByRole('navigation');
  await screen.findByText(/判为/);
  budget();
  fireEvent.click(screen.getByRole('button', { name: /^是/ }));
  expect(await screen.findByText('75%')).toBeVisible();
  expect(screen.getByText('50%')).toBeVisible();
  expect(screen.queryByText('班级均分')).toBeNull();
  expect(screen.getByText('最薄弱考点').nextSibling).toHaveTextContent('相似三角形');
  expect(send.mock.calls[3][0]).toBe('/api/vnext/assessments/exam/report');
  expect(JSON.parse(String(send.mock.calls[3][1]?.body))).toEqual({ input_revision: 4 });
  expect(screen.getByRole('navigation')).toBe(nav);
  budget();
  fireEvent.click(screen.getByText('撤销判分'));
  expect(await screen.findByText('请重新判分')).toBeVisible();
  expect(send.mock.calls[4][0]).toMatch(/\/undo$/);
  expect(JSON.parse(String(send.mock.calls[4][1]?.body))).toMatchObject({
    attempt_id: 'attempt', run_id: 'run', scoring_leaf_id: 'leaf', expected_version: 2,
  });
  budget();
});

it('冲突回读最新卡后才允许重试', async () => {
  const updated = waiting();
  updated.cards[0].expected_version = 8;
  updated.cards[0].outcome = 'correct';
  const { send } = mount(waiting(), new Response(null, { status: 409 }), updated,
    { input_revision: 10, card_id: 'c', state: 'resolved', version: 9 }, roster(), report);
  fireEvent.click(await screen.findByRole('button', { name: /^是/ }));
  expect(await screen.findByText(/判为「正确」/)).toBeVisible();
  expect(send).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('alert')).toHaveTextContent('已更新');
  fireEvent.keyDown(window, { key: 'Enter' });
  await screen.findByText('75%');
  expect(JSON.parse(String(send.mock.calls[3][1]?.body))).toMatchObject({ expected_version: 8 });
});

it('答案开关、逐人返还和撤回均重新读取名单，学生预览只显示安全字段', async () => {
  const original = roster();
  original.report_state = 'ready';
  const hidden = { ...original, show_answers: false };
  const returned = { ...hidden, participants: [{ ...hidden.participants[0], return_no: 6 }] };
  const receipt = { input_revision: 4 };
  const { send } = mount(original, report, receipt, hidden, { ...receipt, version: 6 }, returned, receipt, hidden);
  await screen.findByText('75%');
  expect(send.mock.calls[1][1]?.method).toBe('GET');
  fireEvent.click(screen.getByText('返还给学生'));
  fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(screen.getByRole('switch')).not.toBeChecked());
  const panel = screen.getByRole('region', { name: '学生预览' });
  expect(within(panel).getByText('错误')).toBeVisible();
  expect(panel.innerHTML).not.toMatch(/PRIVATE|答案|解析|rubric|标准|评语/);
  expect(JSON.parse(String(send.mock.calls[2][1]?.body))).toMatchObject({ show_answers: false });
  budget();
  fireEvent.click(screen.getByText('返还给学生甲'));
  fireEvent.click(await screen.findByText('撤回返还'));
  await screen.findByText('返还给学生甲');
  expect(JSON.parse(String(send.mock.calls[6][1]?.body))).toMatchObject({
    participant_id: 'p', attempt_id: 'attempt', expected_return_no: 6,
  });
});

it('空班与未知值不显示假均分，分数按百分之一分换算', () => {
  const points = { ...report, scoring_mode: 'points' as const, average_units: 8625 };
  const { rerender } = render(<ReportPaper report={points} />);
  expect(screen.getByText('86.25')).toBeVisible();
  rerender(<ReportPaper report={{ ...points, average_units: null }} />);
  expect(screen.getByText('暂无数据')).toBeVisible();
  rerender(<ReportPaper report={{ ...points, applicable: 0 }} />);
  expect(screen.getByText(/暂无数据/)).toBeVisible();
  expect(screen.queryByText('班级均分')).toBeNull();
});

it('缺少卡片队列时提供恢复入口，不误判为完成', async () => {
  const { send } = mount({ ...roster(), cards: null }, waiting());
  fireEvent.click(await screen.findByText('重新打开'));
  expect(await screen.findByText(/判为/)).toBeVisible();
  expect(send).toHaveBeenCalledTimes(2);
});

it('暂挂只保留恢复入口，恢复时使用服务端新发的卡片', async () => {
  const deferred = waiting();
  deferred.cards[0].state = 'deferred';
  deferred.cards[0].options = ['resume'];
  const resumed = waiting();
  resumed.cards[0].card_id = 'reissued';
  const { send } = mount(waiting(),
    { input_revision: 5, card_id: 'c', version: 1, state: 'deferred' }, deferred,
    { input_revision: 6, card_id: 'reissued', version: 1, state: 'pending' }, resumed,
    { input_revision: 7, card_id: 'reissued', version: 2, state: 'resolved' }, roster(), report);
  fireEvent.click(await screen.findByText('暂挂'));
  fireEvent.click(await screen.findByText('继续核对'));
  fireEvent.click(await screen.findByRole('button', { name: /^是/ }));
  await screen.findByText('75%');
  expect([1, 3, 5].map(i => {
    const { card_id, option_key } = JSON.parse(String(send.mock.calls[i][1]?.body));
    return [card_id, option_key];
  })).toEqual([['c', 'defer'], ['c', 'resume'], ['reissued', 'confirm']]);
});

it('转人工后直接判分，未知分值保持为空', async () => {
  const manual = roster();
  manual.participants[0].state = 'grading';
  manual.participants[0].results[0].outcome = 'ungraded';
  const { send } = mount(waiting(),
    { input_revision: 5, card_id: 'c', version: 2, state: 'resolved' }, manual,
    { input_revision: 6, version: 3 }, roster(), report);
  fireEvent.click(await screen.findByText('不是'));
  budget();
  fireEvent.click(screen.getByText('转人工批改'));
  fireEvent.change(await screen.findByLabelText('判定'), { target: { value: 'partial' } });
  expect(screen.queryByLabelText('得分')).toBeNull();
  fireEvent.click(screen.getByText('确认判分'));
  await screen.findByText('75%');
  expect(JSON.parse(String(send.mock.calls[3][1]?.body))).toMatchObject({
    outcome: 'partial', earned_units: null, expected_version: 2,
  });
});

it('首次人工批改用版本 0 并提交整数百分之一分', async () => {
  const initial = roster();
  initial.participants[0].state = 'grading';
  initial.participants[0].results = [];
  initial.leaves[0].max_units = 400;
  const { send } = mount(initial, { input_revision: 5, version: 1 }, roster(), report);
  fireEvent.change(await screen.findByLabelText('判定'), { target: { value: 'partial' } });
  fireEvent.change(screen.getByLabelText('得分'), { target: { value: '2.33' } });
  budget();
  fireEvent.click(screen.getByText('确认判分'));
  await screen.findByText('75%');
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toMatchObject({
    outcome: 'partial', earned_units: 233, expected_version: 0,
  });
});

it('报告拒绝旧快照，重新获取输入版本，同一版本出错也能重试', async () => {
  const latest = { ...roster(), input_revision: 5 };
  const { send } = mount(roster(), { ...report, input_revision: 3, correct_rate: 0.9 },
    latest, new Response(null, { status: 503 }), { ...report, input_revision: 5 });
  fireEvent.click(await screen.findByText('重新查看'));
  await screen.findByText('75%');
  expect(screen.queryByText('90%')).toBeNull();
  expect(send).toHaveBeenCalledTimes(5);
  expect(JSON.parse(String(send.mock.calls[4][1]?.body))).toEqual({ input_revision: 5 });
});

it('判分、返还和报告按原卷区分重号及分问，写入仍用真实评分项和版本', async () => {
  const data = roster();
  data.leaves = [
    { item_id: 'a', scoring_leaf_id: 'a-leaf', standard: '依据二', order_index: 2,
      display_no: '1.', part_label: '填空', max_units: 100 },
    { item_id: 'z', scoring_leaf_id: 'z-leaf', standard: '依据一', order_index: 1,
      display_no: '1.', part_label: '计算 · 第 1 小问', max_units: 100 },
    { item_id: 'z', scoring_leaf_id: 'b-leaf', standard: '补充', order_index: 1,
      display_no: '1.', part_label: '计算 · 第 2 小问', max_units: 100 },
  ];
  const person = data.participants[0];
  person.results = data.leaves.map<(typeof person.results)[number]>(leaf => ({
    scoring_leaf_id: leaf.scoring_leaf_id, version: 3, teacher_locked: true,
    outcome: leaf.order_index === 1 ? 'correct' : 'wrong', earned_units: leaf.order_index === 1 ? 100 : 0,
  })).reverse();
  const pending = structuredClone(data);
  pending.participants[0].state = 'grading';
  pending.participants[0].results = [];
  const { send } = mount(pending, { input_revision: 5, version: 1 }, data, report);
  expect(await screen.findByText(/第 1 题 · 1\. · 计算 · 第 1 小问/)).toBeVisible();
  expect(screen.getByText('依据一')).toBeVisible();
  fireEvent.click(screen.getByText('确认判分'));
  await waitFor(() => expect(send.mock.calls.length).toBeGreaterThanOrEqual(3));
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toMatchObject({
    scoring_leaf_id: 'z-leaf', expected_version: 0, earned_units: 100,
  });
  fireEvent.click(screen.getByText('返还给学生'));
  const rows = within(await screen.findByRole('table')).getAllByRole('row');
  expect(rows[1]).toHaveTextContent('第 1 题 · 1. · 计算 · 第 1 小问正确1 / 1');
  expect(rows[2]).toHaveTextContent('计算 · 第 2 小问正确1 / 1');
  expect(rows[3]).toHaveTextContent('第 2 题 · 1. · 填空错误0 / 1');
});
