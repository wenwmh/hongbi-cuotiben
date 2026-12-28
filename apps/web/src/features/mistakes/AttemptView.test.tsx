import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { createAppRouter } from '@/app/router';

const snapshotBase = '/api/student/assignments/a-old/snapshot-figures/1';
const now = '2026-12-20T00:00:00Z';
function attempt(key: 'old' | 'new') {
  return {
    questionResultId: 'r-' + key,
    questionId: 'q',
    questionVersion: key === 'old' ? 'v1' : 'v2',
    questionNo: '1',
    batchId: 'b-' + key,
    batchTitle: key === 'old' ? '期中测验' : '期末测验',
    classId: 'c',
    assignmentId: 'a-' + key,
    submissionId: 's-' + key,
    assessmentDate: key === 'old' ? '2026-10-01' : '2026-12-20',
    source: key === 'old' ? 'exam' : 'homework',
    topics: ['函数'],
    studentAnswerLatex: 'ANSWER-' + key,
    verdict: 'wrong',
    score: 0,
    maxScore: 5,
    teacherOverridden: false,
    recheckStatus: null,
    decisions: [],
  };
}

function openBook(
  search = '',
  options: {
    withdrawn?: boolean;
    nullCorrections?: boolean;
    fallback?: boolean;
    composite?: boolean;
    vector?: boolean;
    sameVersion?: boolean;
    released?: boolean;
    currentFallback?: boolean;
    denyOld?: boolean;
    legacy?: boolean;
  } = {},
) {
  const attempts = options.withdrawn ? [attempt('old')] : [attempt('new'), attempt('old')];
  const requests: string[] = [];
  const corrections: {
    index: number;
    answer: string;
    createdAt: string;
    hasImage: boolean;
    imageMime: null;
  }[] = [];
  let favorite = false;
  function row(a: ReturnType<typeof attempt>, visible = attempts) {
    const old = a.questionResultId === 'r-old';
    const fallback = old ? options.fallback : options.currentFallback;
    const frozen = old && !fallback;
    const composite = frozen && options.composite;
    const released = !old && options.released;
    return {
      id: 'merged',
      questionId: 'q',
      title: '函数练习',
      stemLatex: old && !fallback ? 'OLDSTEM' : 'NEWSTEM',
      stemSource: fallback || options.sameVersion ? 'current_mistake' : 'assignment_snapshot',
      bodyFallback: Boolean(fallback),
      answerLatex: released ? 'TOPANSWER' : '',
      rubric: released ? [{ id: 'r', step: 'TOPSTEP', points: 1 }] : [],
      studentWrongLatex: a.studentAnswerLatex,
      analysisLatex: old ? '' : '期末解析',
      figureSvg: null,
      figureImageUrl: composite ? snapshotBase : null,
      hasFigureImage: false,
      figureMode: 'auto',
      figureKind: options.vector ? 'geometry' : 'none',
      parts: options.vector ? [{
        id: 'vector', partNo: '(1)', stemLatex: 'VECTORPART', figureKind: 'none',
        figureSvg: '<svg viewBox="0 0 30 20"><text>VECTOR</text></svg>',
        figureImageUrl: snapshotBase + '?partId=vector',
        maxScore: 0, structuredOptions: [],
      }, {
        id: 'plain', partNo: '(2)', stemLatex: 'TEXTONLY', maxScore: 0,
      }] : released ? [{
        id: 'p', partNo: '(1)', stemLatex: 'SUBQUESTION', maxScore: 4,
        answerLatex: 'SUBANSWER', analysisLatex: 'SUBANALYSIS',
        rubric: [{ id: 's', step: 'SUBSTEP', points: 2 }],
      }] : composite ? [{
        id: 'part', partNo: '(1)', stemLatex: 'OLDPART', optionLayout: 'list',
        optionsJson: ['OLDPARTOPTION'], structuredOptions: [],
        figureImageUrl: snapshotBase + '?partId=part',
      }] : [],
      optionsJson: frozen ? ['OLDOPTION'] : ['NEWOPTION'],
      structuredOptions: composite
        ? [{ key: 'A', contentLatex: 'OLDSTRUCTURED', figureImageUrl: snapshotBase + '?optionKey=A' }]
        : [],
      optionLayout: frozen ? 'grid-2' : 'list',
      answerSource: 'teacher',
      answerSliceUrl: null,
      favorite,
      mastered: false,
      corrected: corrections.length > 0,
      correctionCount: corrections.length,
      corrections: options.nullCorrections ? null : corrections,
      attemptCount: visible.length,
      attempts: options.legacy
        ? null
        : visible.map((a) => (options.nullCorrections ? { ...a, topics: null } : a)),
      source: {
        classId: a.classId,
        className: old ? '' : '二班',
        assignmentId: a.assignmentId,
        assignmentTitle: a.batchTitle,
        questionResultId: a.questionResultId,
        questionNo: a.questionNo,
        page: null,
        showAnswers: !old || Boolean(composite),
      },
      createdAt: now,
      updatedAt: now,
    };
  }
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://localhost');
    const path = url.pathname;
    if (path === '/api/me') return Response.json({ id: 'u', username: '小林', role: 'student', prefs: {} });
    if (!path.startsWith('/api/student/mistakes')) return Response.json([]);
    requests.push((init.method ?? 'GET') + ' ' + path + url.search);
    if (path === '/api/student/mistakes') {
      const id = url.searchParams.get('questionResultId');
      const source = url.searchParams.get('source');
      const visible = attempts.filter((a) => !source || source === 'all' || source === a.source);
      const selected = id ? visible.find((a) => a.questionResultId === id) : visible[0];
      return Response.json(selected && !(options.denyOld && id === 'r-old') ? [row(selected, visible)] : []);
    }
    if (path === '/api/student/mistakes/merged' && init.method === 'PATCH') {
      favorite = JSON.parse(String(init.body)).favorite;
      return Response.json(row(attempts[0]));
    }
    if (path === '/api/student/mistakes/merged/corrections' && init.method === 'POST') {
      corrections.push({
        index: 0,
        answer: JSON.parse(String(init.body)).answer,
        createdAt: now,
        hasImage: false,
        imageMime: null,
      });
      return Response.json(row(attempts[0]), { status: 201 });
    }
    return Response.json({}, { status: 404 });
  });
  const router = createAppRouter(['/student/mistakes' + search]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <AppProviders client={client}>
      <RouterProvider router={router} />
    </AppProviders>,
  );
  return { requests, router, client };
}

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('撤回最近测评后仅渲染可见的旧作答，空订正兼容 null=%s', async (nullCorrections) => {
  const { client } = openBook('', { withdrawn: true, nullCorrections });
  expect(await screen.findByText('ANSWER-old')).toBeVisible();
  expect(screen.getByText('尚无订正记录')).toBeVisible();
  expect(screen.queryByText('ANSWER-new')).toBeNull();
  expect(screen.queryByRole('group', { name: '切换作答' })).toBeNull();
  expect(client.getQueryData(['student', 'mistakes', {}])).toMatchObject([
    { corrections: [], attempts: [{ questionResultId: 'r-old', topics: nullCorrections ? [] : ['函数'] }] },
  ]);
});

it('旧接口缺少作答数组时仍可打开错题和订正表单', async () => {
  const { client } = openBook('', { legacy: true, nullCorrections: true });
  expect(await screen.findByText('ANSWER-new')).toBeVisible();
  expect(screen.getByLabelText('订正答案与解题思路')).toBeVisible();
  expect(client.getQueryData(['student', 'mistakes', {}])).toMatchObject([
    { corrections: [], attempts: [], topics: [] },
  ]);
});

it('旧作业队列选择首次出现的历史结果，两个题版共用一张订正卡片', async () => {
  openBook('?assignmentId=a-old&queue=r-old,r-new', { fallback: true });
  expect(await screen.findByText('ANSWER-old')).toBeVisible();
  expect(screen.getByText(/本次作业订正队列（1 \/ 1）/)).toBeVisible();
  expect(screen.getByText(/原作业历史题面不可还原/)).toBeVisible();
});

it('旧次深链展示冻结题面和历史作答，订正与收藏写回共享错题且不切换作答', async () => {
  const { requests, router } = openBook('?questionResultId=r-old');
  expect(await screen.findByText('ANSWER-old')).toBeVisible();
  expect(screen.getByText('OLDSTEM')).toBeVisible();
  expect(screen.getByText('OLDOPTION')).toBeVisible();
  expect(screen.queryByText('NEWOPTION')).toBeNull();
  expect(screen.getByText(/期中测验 · 第 1 题/)).toBeVisible();
  expect(screen.queryByText('ANSWER-new')).toBeNull();
  expect(screen.queryByText(/不可还原/)).toBeNull();
  expect(screen.queryByText('查看标准解析')).toBeNull();
  expect(within(screen.getByRole('list', { name: '错题目录' })).getAllByRole('listitem')).toHaveLength(1);
  expect(router.state.location.search).toBe('');
  expect(requests).toContain('GET /api/student/mistakes?questionResultId=r-old');
  fireEvent.click(screen.getByRole('button', { name: '收藏此错题' }));
  await screen.findByRole('button', { name: '取消收藏此错题' });
  fireEvent.change(screen.getByLabelText('订正答案与解题思路'), { target: { value: '重新计算' } });
  fireEvent.click(screen.getByRole('button', { name: '提交本次订正' }));
  expect(await screen.findByText('重新计算')).toBeVisible();
  expect(requests.filter((r) => !r.startsWith('GET'))).toEqual([
    'PATCH /api/student/mistakes/merged',
    'POST /api/student/mistakes/merged/corrections',
  ]);
  expect(screen.getByText('ANSWER-old')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /最新作答/ }));
  expect(await screen.findByText('ANSWER-new')).toBeVisible();
  expect(screen.getByText(/二班 · 期末测验/)).toBeVisible();
  expect(screen.getByText('重新计算')).toBeVisible();
});

it('最新深链切换到无法还原的历史题面时明确标注，再切回最新作答', async () => {
  openBook('?questionResultId=r-new', { fallback: true });
  expect(await screen.findByText('ANSWER-new')).toBeVisible();
  expect(screen.getByRole('button', { name: /最新作答/ })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: /历史作答/ }));
  expect(await screen.findByText('ANSWER-old')).toBeVisible();
  const warning = screen.getByText(/原作业历史题面不可还原/);
  expect(within(warning.closest('section')!).getByText('NEWSTEM')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /最新作答/ }));
  expect(await screen.findByText('ANSWER-new')).toBeVisible();
  expect(screen.queryByText(/不可还原/)).toBeNull();
});

it('旧作答权限已撤回时不以最新作答冒充旧次', async () => {
  openBook('?questionResultId=r-old', { denyOld: true });
  await screen.findByText(/暂时无法查看这次作答/);
  expect(screen.queryByText('ANSWER-old')).toBeNull();
  expect(screen.queryByText('ANSWER-new')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /最新作答/ }));
  await waitFor(() => expect(screen.getByText('ANSWER-new')).toBeVisible());
});

it('考试筛选只展示考试作答，收藏和订正返回的最新作业不会覆盖考试记录', async () => {
  const { requests, client } = openBook('?source=exam');
  expect(await screen.findByText('ANSWER-old')).toBeVisible();
  expect(requests).toEqual(['GET /api/student/mistakes?source=exam']);
  expect(screen.queryByText('ANSWER-new')).toBeNull();
  expect(screen.queryByText(/累计错 2 次/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '收藏此错题' }));
  await screen.findByRole('button', { name: '取消收藏此错题' });
  fireEvent.change(screen.getByLabelText('订正答案与解题思路'), { target: { value: '考试订正' } });
  fireEvent.click(screen.getByRole('button', { name: '提交本次订正' }));
  expect(await screen.findByText('考试订正')).toBeVisible();
  expect(screen.getByText('ANSWER-old')).toBeVisible();
  expect(screen.queryByRole('group', { name: '切换作答' })).toBeNull();
  expect(client.getQueryData(['student', 'mistakes', { source: 'exam' }])).toMatchObject([
    { attemptCount: 1, attempts: [{ questionResultId: 'r-old' }] },
  ]);
});

it('非法来源按全部请求，切换到考试深链后保留来源并隔离缓存', async () => {
  const { requests, router } = openBook('?source=invalid');
  expect(await screen.findByText('ANSWER-new')).toBeVisible();
  expect(requests).toEqual(['GET /api/student/mistakes']);
  await act(() => router.navigate('/student/mistakes?source=exam&questionResultId=r-old'));
  expect(await screen.findByText('ANSWER-old')).toBeVisible();
  await waitFor(() => expect(router.state.location.search).toBe('?source=exam'));
  expect(requests).toEqual(['GET /api/student/mistakes', 'GET /api/student/mistakes?source=exam']);
  expect(screen.queryByText('ANSWER-new')).toBeNull();
});

it('考试范围内的历史深链不能回查到作业作答', async () => {
  const { requests } = openBook('?source=exam&questionResultId=r-new');
  await screen.findByText(/未找到这道错题/);
  await waitFor(() =>
    expect(requests).toContain('GET /api/student/mistakes?source=exam&questionResultId=r-new'),
  );
  expect(screen.queryByText('ANSWER-new')).toBeNull();
});

it('全部来源的旧次作答精确查询保留显式来源', async () => {
  const { requests } = openBook('?source=all&questionResultId=r-old');
  expect(await screen.findByText('ANSWER-old')).toBeVisible();
  expect(requests).toContain('GET /api/student/mistakes?source=all&questionResultId=r-old');
});

it('考试筛选渲染同版结构化选项、布局和小问，不添加虚构的分值', async () => {
  openBook('?source=exam', { composite: true });
  const option = await screen.findByText('OLDSTRUCTURED');
  expect(option.closest('ul')).toHaveAttribute('data-option-layout', 'grid-2');
  expect(screen.getByText('OLDPART')).toBeVisible();
  expect(screen.getByText('OLDPARTOPTION').closest('ul')).toHaveAttribute('data-option-layout', 'list');
  const section = option.closest('section')!;
  expect(Array.from(section.querySelectorAll('img'), (image) => image.getAttribute('src'))).toEqual([
    snapshotBase,
    snapshotBase + '?optionKey=A',
    snapshotBase + '?partId=part',
  ]);
  expect(screen.queryByText('0分')).toBeNull();
  expect(screen.queryByText('NEWOPTION')).toBeNull();
});

it.each(['?source=exam', '?questionResultId=r-new'])('筛选和多次作答均提示整题回退 %s', async (search) => {
  openBook(search, { fallback: true, currentFallback: true });
  const warning = await screen.findByText(/原作业历史题面不可还原/);
  expect(within(warning.closest('section')!).getByText('NEWOPTION')).toBeVisible();
  expect(screen.queryByText('OLDSTEM')).toBeNull();
  expect(screen.queryByText('OLDOPTION')).toBeNull();
});

it.each(['', '?source=homework', '?questionResultId=r-old'])('同版无快照不误报回退 %s', async (search) => {
  openBook(search, { sameVersion: true });
  expect(await screen.findByText(search.includes('r-old') ? 'ANSWER-old' : 'ANSWER-new')).toBeVisible();
  expect(screen.queryByText(/不可还原/)).toBeNull();
});

it('同版快照显示真实小问分值，展开后才显示参考答案、解析和采分点', async () => {
  openBook('', { released: true });
  expect(await screen.findByText(/（4 分）/)).toBeVisible();
  expect(screen.queryByText('SUBANSWER')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看标准解析' }));
  for (const text of ['TOPANSWER', '期末解析', 'TOPSTEP', 'SUBANSWER', 'SUBANALYSIS', 'SUBSTEP']) {
    expect(screen.getByText(text)).toBeVisible();
  }
});

it('复合数理题只在有图的小问展示矢量图，继承父题类型并屏蔽光栅', async () => {
  openBook('?source=exam', { vector: true });
  const stem = await screen.findByText('VECTORPART');
  expect(screen.getByText('VECTOR')).toBeInTheDocument();
  expect(screen.getByText('TEXTONLY')).toBeVisible();
  expect(screen.queryByText('矢量图缺失，待审')).toBeNull();
  expect(stem.closest('section')!.querySelector('img')).toBeNull();
  expect(screen.queryByText(/不可还原/)).toBeNull();
});
