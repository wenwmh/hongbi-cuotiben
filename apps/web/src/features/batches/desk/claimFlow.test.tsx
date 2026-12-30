import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient } from '@tanstack/react-query';
import { useState, type ComponentProps } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppProviders } from '@/app/providers';
import { api } from '@/lib/api';
import { SubmissionList } from '../detail/SubmissionList';
import { BatchStrategyDialog } from '../detail/BatchStrategyDialog';
import { useBatchStrategy } from '../detail/useBatchStrategy';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Props = ComponentProps<typeof SubmissionList>;
function ClaimFlow() {
  const [classId, setClassId] = useState<string | null>(null);
  const batch = {
    id: 'b1', classId, ownerId: 't', title: '出门考', referenceText: '', referenceFiles: [],
    assessmentDate: '2026-12-05', assessmentSource: 'exit_ticket', createdAt: '2026-12-05T00:00:00Z',
  };
  const detail = {
    batchId: batch.id, batch, isUploadBatch: true, meQuery: {},
    submissions: [{ id: 's1', batchId: 'b1', label: 'S01', status: 'done', sourceFiles: [], totalScore: null }],
  } as unknown as Props['detail'];
  const strategy = useBatchStrategy({ detail });
  const uploads = { rosterQuery: { data: [
    { id: 'a', displayName: '小明', username: '001' }, { id: 'b', username: '小李' },
  ] } } as unknown as Props['uploads'];
  vi.mocked(api.updateBatch).mockImplementation(async (_, patch) => {
    setClassId(patch.classId ?? null);
    return detail.batch;
  });
  return <>
    <SubmissionList detail={detail} actions={{} as Props['actions']} uploads={uploads} />
    <BatchStrategyDialog detail={detail} strategy={strategy} />
  </>;
}

// @invariant HB-INV-BATCH-TABS
it('在答卷行补绑班级与日期，再按姓名认领已批卷并刷新历史', async () => {
  const client = new QueryClient();
  const invalidated = vi.spyOn(client, 'invalidateQueries');
  vi.spyOn(api, 'listPromptTemplates').mockResolvedValue([]);
  vi.spyOn(api, 'listClasses').mockResolvedValue([
    { id: 'c', ownerId: 't', name: '一班', code: '100111', createdAt: '2026-12-05T00:00:00Z' },
  ]);
  vi.spyOn(api, 'updateBatch');
  const fetch = vi.fn().mockResolvedValue(Response.json({ id: 's1', studentId: 'a' }));
  vi.stubGlobal('fetch', fetch);
  render(<AppProviders client={client}><MemoryRouter><ClaimFlow /></MemoryRouter></AppProviders>);
  fireEvent.click(screen.getByText('先关联班级，再认领'));
  const room = await screen.findByRole('combobox', { name: '所属班级' });
  await waitFor(() => expect(room).toBeEnabled());
  fireEvent.keyDown(room, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: '一班' }));
  fireEvent.change(screen.getByLabelText('测评日期'), { target: { value: '2026-09-30' } });
  fireEvent.click(screen.getByRole('button', { name: '保存批改策略' }));
  fireEvent.click(await screen.findByRole('button', { name: 'S01 · 认领学生' }));
  expect(api.updateBatch).toHaveBeenCalledWith('b1', expect.objectContaining({ classId: 'c', assessmentDate: '2026-09-30' }));
  fireEvent.change(screen.getByLabelText('搜索本班学生'), { target: { value: '明' } });
  expect(screen.queryByText('小李')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /小明/ }));
  await waitFor(() => expect(invalidated).toHaveBeenCalledWith({ queryKey: ['class-student-mistakes', 'c'] }));
  expect(invalidated).toHaveBeenCalledWith({ queryKey: ['batch', 'b1', 'stats'] });
  expect(fetch).toHaveBeenCalledWith('/api/submissions/s1',
    expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ studentId: 'a' }) }));
});
