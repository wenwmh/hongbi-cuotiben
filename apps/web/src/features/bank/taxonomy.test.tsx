import { useState } from 'react';
import { batchTaxonomyInput } from '@hongbi/schema';
import { QueryClient } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import * as downloads from '@/lib/api';
import { taxonomyApi } from '@/lib/taxonomyApi';
import { BatchTaxonomy } from './BatchTaxonomy';
import { QuestionArchive } from './QuestionArchive';
import { TaxonomyPicker } from './TaxonomyPicker';
import { TaxonomyTree } from './TaxonomyTree';
import { listQuestions } from './catalog';
import { taxonomyRows } from './taxonomy';

const root = { id: 'root', name: '几何', subject: '数学', parentId: null, sortOrder: 0, questionCount: 0 };
const child = { ...root, id: 'child', name: '三角形', parentId: root.id, questionCount: 2 };
const button = (name: string) => screen.getByRole('button', { name });
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Picker() {
  const [value, setValue] = useState(['函数、方程']);
  return <TaxonomyPicker subject="数学" value={value} onChange={setValue} />;
}

// @regression HB-REG-REAL-E2E-20261229
it('考点读取中或失败时回车不会新建节点', async () => {
  let fail!: (error: Error) => void;
  vi.spyOn(taxonomyApi, 'list').mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  const create = vi.spyOn(taxonomyApi, 'create');
  render(<AppProviders client={client()}><Picker /></AppProviders>);
  const input = screen.getByLabelText('知识点标签');
  fireEvent.change(input, { target: { value: '面积' } });
  expect(await screen.findByText('正在读取考点…')).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter' });
  fail(new Error('读取失败'));
  expect(await screen.findByText('读取失败，重试')).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(screen.queryByText('新建并选用')).toBeNull();
  expect(create).not.toHaveBeenCalled();
});

// @regression HB-REG-REAL-E2E-20261229
it('跳过空白或超长旧节点，保留其下级和 200 个非 BMP 数学字符', async () => {
  const math = { ...root, id: 'math', name: '𝒜'.repeat(200) };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json([
    { ...root, name: '  ' }, child, { ...root, id: 'long', name: '旧'.repeat(401) }, math,
  ])));
  const valid = await taxonomyApi.list('数学');
  expect(valid).toEqual([child, math]);
  expect(taxonomyRows(valid).map(row => row.path)).toEqual([child.name, math.name]);
});

// @regression HB-REG-REAL-E2E-20261229
it('批量设置拒绝重复题号或考点编号', () => {
  const batch = { mode: 'append', questionIds: ['q'], topicIds: ['a'] };
  expect(batchTaxonomyInput.safeParse({ ...batch, questionIds: ['q', 'q'] }).success).toBe(false);
  expect(batchTaxonomyInput.safeParse({ ...batch, topicIds: ['a', 'a'] }).success).toBe(false);
});

// @regression HB-REG-REAL-E2E-20261229
it('层级搜索保留旧考点中的顿号，回车新建下级后可改为主考点', async () => {
  vi.spyOn(taxonomyApi, 'list').mockResolvedValue([root, child]);
  const create = vi.spyOn(taxonomyApi, 'create').mockResolvedValue({
    ...child, id: 'new', name: '勾股定理', parentId: child.id,
  });
  render(<AppProviders client={client()}><Picker /></AppProviders>);
  fireEvent.click(button('选考点'));
  const input = screen.getByLabelText('知识点标签');
  fireEvent.change(input, { target: { value: '三角' } });
  expect(await screen.findByRole('button', { name: '几何 / 三角形' })).toBeVisible();
  fireEvent.change(input, { target: { value: '勾股定理' } });
  const parentCombo = screen.getByRole('combobox', { name: '新考点的上级分类' });
  fireEvent.keyDown(parentCombo, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: '几何 / 三角形' }));
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('button', { name: '设为主考点 勾股定理' }));
  expect(create.mock.calls[0][0]).toEqual({ subject: '数学', name: '勾股定理', parentId: child.id });
  expect(button('主考点 勾股定理')).toHaveAttribute('aria-pressed', 'true');
  expect(button('设为主考点 函数、方程')).toBeVisible();
});

// @regression HB-REG-REAL-E2E-20261229
it('按父分类筛题传节点 ID，收起分支隐藏子考点，改名保留原上级', async () => {
  vi.spyOn(taxonomyApi, 'list').mockResolvedValue([root, child]);
  const update = vi.spyOn(taxonomyApi, 'update').mockResolvedValue({ ...child, name: '三角形性质' });
  const fetch = vi.fn().mockResolvedValue(Response.json({ items: [], total: 0 }));
  vi.stubGlobal('fetch', fetch);
  const select = (topicId: string) => void listQuestions({ topicId }, new AbortController().signal);
  render(<AppProviders client={client()}><TaxonomyTree selected={child.id} select={select} /></AppProviders>);
  fireEvent.click(await screen.findByText('几何'));
  expect(fetch).toHaveBeenCalledWith('/api/questions?topicId=root', expect.anything());
  fireEvent.click(button('展开或收起 几何'));
  expect(screen.queryByText('三角形')).toBeNull();
  fireEvent.click(button('管理考点分类'));
  fireEvent.change(screen.getByLabelText('分类或考点名称'), { target: { value: '三角形性质' } });
  fireEvent.click(button('保存修改'));
  await waitFor(() => expect(update).toHaveBeenCalledWith(child.id, {
    name: '三角形性质', sortOrder: 0, parentId: root.id,
  }));
});

// @regression HB-REG-REAL-E2E-20261229
it('试卷批量替换使用去重后的题库编号和主次考点顺序', async () => {
  const fetch = vi.fn(async (path: string) => {
    if (path.endsWith('/details')) return Response.json({ items: [{ subject: '数学' }, { subject: '数学' }] });
    if (path.includes('/taxonomy?')) return Response.json([root, child]);
    return Response.json({ count: 2 });
  });
  vi.stubGlobal('fetch', fetch);
  render(<AppProviders client={client()}><BatchTaxonomy questions={[{ id: 'a' }, { id: 'b' }, { id: 'a' }]} /></AppProviders>);
  fireEvent.click(button('批量设置考点'));
  fireEvent.click(await screen.findByLabelText('替换全部考点'));
  fireEvent.click(button('选考点'));
  fireEvent.click(await screen.findByText('几何'));
  fireEvent.click(button('几何 / 三角形'));
  fireEvent.click(button('设为主考点 三角形'));
  fireEvent.click(button('确认替换'));
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/questions/batch-taxonomy', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ mode: 'replace', questionIds: ['a', 'b'], topicIds: ['child', 'root'] }),
  })));
  expect(await screen.findByText('已更新 2 道题的考点')).toBeVisible();
});

// @regression HB-REG-REAL-E2E-20261229
it('题库按勾选导出 ZIP，导入发送原文件并反馈待补全数量', async () => {
  const download = vi.spyOn(downloads, 'triggerBlobDownload').mockImplementation(() => {});
  const fetch = vi.fn().mockResolvedValueOnce(new Response('archive', { headers: { 'Content-Type': 'application/zip' } }))
    .mockResolvedValueOnce(Response.json({ questionIds: ['q1', 'q2'], incomplete: 1 }));
  vi.stubGlobal('fetch', fetch);
  render(<AppProviders client={client()}><QuestionArchive selected={['a', 'b']} /></AppProviders>);
  fireEvent.click(button('导出题库归档包 (ZIP)'));
  fireEvent.click(button('下载归档包'));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledWith('/api/questions/archive/export', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ questionIds: ['a', 'b'] }),
  }));
  const zip = new File(['archive'], 'questions.zip');
  fireEvent.change(screen.getByLabelText('选择题库归档包'), { target: { files: [zip] } });
  expect(await screen.findByText('已导入 2 道题，其中 1 道待补全')).toBeVisible();
  expect(fetch).toHaveBeenCalledWith('/api/questions/archive/import', expect.objectContaining({ body: zip }));
  expect(fetch.mock.calls[1][1].headers.get('Content-Type')).toBe('application/zip');
});

// @regression HB-REG-REAL-E2E-20261229
it('归档包为空、过大或在微信内下载时先提示，不发请求', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<AppProviders client={client()}><QuestionArchive selected={['q']} /></AppProviders>);
  const input = screen.getByLabelText('选择题库归档包');
  const zip = new File([], 'questions.zip');
  fireEvent.change(input, { target: { files: [zip] } });
  expect(await screen.findByText(/归档包为空/)).toBeVisible();
  Object.defineProperty(zip, 'size', { value: 46_000_001 });
  fireEvent.change(input, { target: { files: [zip] } });
  expect(await screen.findByText(/归档包超过 46 MB/)).toBeVisible();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('MicroMessenger');
  fireEvent.click(button('导出题库归档包 (ZIP)'));
  fireEvent.click(button('下载归档包'));
  expect(await screen.findByText(downloads.WECHAT_DOWNLOAD_GUIDE)).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
});

// @regression HB-REG-REAL-E2E-20261229
it('未入正式库的 AI 候选考点显式标注并支持一键采纳，侧栏默认折叠空考点并支持一键清理', async () => {
  const emptyUnassigned = { ...root, id: 'empty-1', name: '旧自动考点', subject: '', questionCount: 0 };
  vi.spyOn(taxonomyApi, 'list').mockResolvedValue([emptyUnassigned, root, child]);
  const create = vi.spyOn(taxonomyApi, 'create').mockResolvedValue({
    ...root, id: 'adopted-1', name: '函数、方程', questionCount: 1,
  });
  const prune = vi.spyOn(taxonomyApi, 'prune').mockResolvedValue({ deleted: 1 });

  render(
    <AppProviders client={client()}>
      <Picker />
      <TaxonomyTree selected="" select={() => {}} />
    </AppProviders>,
  );

  expect(await screen.findByText('AI 候选')).toBeVisible();
  fireEvent.click(button('纳为正式考点 函数、方程'));
  await waitFor(() => expect(create.mock.calls[0]?.[0]).toEqual({
    name: '函数、方程', subject: '数学', parentId: null,
  }));

  // 有题目的正式分类优先展示，0 题空节点默认收起且支持按需显示与一键清理
  expect(screen.queryByText('旧自动考点')).toBeNull();
  fireEvent.click(button('显示空考点 (1)'));
  expect(await screen.findByText('旧自动考点')).toBeVisible();

  fireEvent.click(button('管理考点分类'));
  fireEvent.click(await screen.findByRole('button', { name: '清理无题空考点 (1)' }));
  await waitFor(() => expect(prune).toHaveBeenCalledOnce());
});
