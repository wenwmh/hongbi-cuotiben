import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { BatchDetail } from '@hongbi/schema';
import {
  BatchDuplicatePagesNotice,
  SubmissionDuplicatePageNotice,
} from './BatchDuplicatePagesNotice';

type DuplicatePages = NonNullable<BatchDetail['duplicatePages']>;

const duplicatePages: DuplicatePages = {
  groups: [
    {
      id: 'full:abc',
      kind: 'full_duplicate',
      entries: [
        {
          submissionId: 'sub-a',
          studentId: 'stu-a',
          studentName: '学生甲',
          label: '学生甲',
          pageIndex: 1,
          sha256Prefix: 'aaaaaaaaaaaa',
        },
        {
          submissionId: 'sub-a',
          studentId: 'stu-a',
          studentName: '学生甲',
          label: '学生甲',
          pageIndex: 2,
          sha256Prefix: 'bbbbbbbbbbbb',
        },
        {
          submissionId: 'sub-b',
          studentId: 'stu-b',
          studentName: '学生乙',
          label: '学生乙',
          pageIndex: 1,
          sha256Prefix: 'aaaaaaaaaaaa',
        },
        {
          submissionId: 'sub-b',
          studentId: 'stu-b',
          studentName: '学生乙',
          label: '学生乙',
          pageIndex: 2,
          sha256Prefix: 'bbbbbbbbbbbb',
        },
      ],
    },
    {
      id: 'partial:def',
      kind: 'partial_duplicate',
      entries: [
        {
          submissionId: 'sub-c',
          studentId: 'stu-c',
          studentName: '学生丙',
          label: '学生丙',
          pageIndex: 1,
          sha256Prefix: 'aaaaaaaaaaaa',
        },
        {
          submissionId: 'sub-d',
          studentId: 'stu-d',
          studentName: '学生丁',
          label: '学生丁',
          pageIndex: 2,
          sha256Prefix: 'aaaaaaaaaaaa',
        },
      ],
    },
  ],
};

function renderInRouter(ui: React.ReactNode) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

describe('BatchDuplicatePagesNotice', () => {
  it('renders nothing when there are no duplicate groups', () => {
    const { container } = renderInRouter(
      <BatchDuplicatePagesNotice batchId="batch-1" duplicatePages={{ groups: [] }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a neutral collapsed summary and expands to comparison details', () => {
    renderInRouter(<BatchDuplicatePagesNotice batchId="batch-1" duplicatePages={duplicatePages} />);

    const toggle = screen.getByRole('button', { name: /检出 2 组跨学生相同图片页/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.textContent).toContain('含 1 组整卷一致');
    expect(toggle.textContent).toContain('请核对是否误传或需要确认');
    expect(screen.queryByText('整卷一致')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const fullCard = screen.getByText('整卷一致').closest('article');
    const partialCard = screen.getByText('部分页相同').closest('article');
    expect(fullCard).not.toBeNull();
    expect(partialCard).not.toBeNull();

    const fullScope = within(fullCard!);
    expect(fullScope.getByText('2 份答卷')).toBeInTheDocument();
    expect(fullScope.getByText('学生甲')).toBeInTheDocument();
    expect(fullScope.getByText('学生乙')).toBeInTheDocument();
    expect(fullScope.getAllByText(/第 1 页 · aaaaaaaaaaaa/)).toHaveLength(2);
    expect(fullScope.getAllByText(/第 2 页 · bbbbbbbbbbbb/)).toHaveLength(2);

    const links = fullScope.getAllByRole('link', { name: '查看答卷' });
    expect(links[0]).toHaveAttribute('href', '/batches/batch-1/submissions/sub-a?page=1');
    expect(links[1]).toHaveAttribute('href', '/batches/batch-1/submissions/sub-b?page=1');

    fireEvent.click(toggle);
    expect(screen.queryByText('整卷一致')).toBeNull();
  });
});

describe('SubmissionDuplicatePageNotice', () => {
  it('lists exact page matches against other students with comparison links', () => {
    renderInRouter(
      <SubmissionDuplicatePageNotice
        batchId="batch-1"
        currentSubmissionId="sub-a"
        duplicatePages={duplicatePages}
      />,
    );

    const notice = screen.getByRole('note');
    expect(notice.textContent).toContain('第 1 页与 学生乙 第 1 页内容完全一致');
    expect(notice.textContent).toContain('第 2 页与 学生乙 第 2 页内容完全一致');
    const links = within(notice).getAllByRole('link', { name: '对比' });
    expect(links[0]).toHaveAttribute('href', '/batches/batch-1/submissions/sub-b?page=1');
    expect(links[1]).toHaveAttribute('href', '/batches/batch-1/submissions/sub-b?page=2');
    expect(notice.textContent).not.toContain('学生甲');
  });

  it('links the same source image after the second submission swaps B and A', () => {
    const swapped = structuredClone(duplicatePages);
    for (const entry of swapped.groups[0].entries) {
      if (entry.submissionId === 'sub-b') entry.pageIndex = 3 - entry.pageIndex;
    }
    renderInRouter(
      <SubmissionDuplicatePageNotice batchId="batch-1" currentSubmissionId="sub-a" duplicatePages={swapped} />,
    );
    const notice = screen.getByRole('note');
    expect(notice.textContent).toContain('第 1 页与 学生乙 第 2 页内容完全一致');
    expect(within(notice).getAllByRole('link', { name: '对比' })[0])
      .toHaveAttribute('href', '/batches/batch-1/submissions/sub-b?page=2');
  });

  it('ignores same-student entries and renders nothing without cross-student matches', () => {
    const sameStudentOnly: DuplicatePages = {
      groups: [
        {
          id: 'full:same',
          kind: 'full_duplicate',
          entries: [
            {
              submissionId: 'sub-a',
              studentId: 'stu-a',
              studentName: '学生甲',
              label: '学生甲',
              pageIndex: 1,
              sha256Prefix: 'aaaaaaaaaaaa',
            },
            {
              submissionId: 'sub-a-2',
              studentId: 'stu-a',
              studentName: '学生甲',
              label: '学生甲',
              pageIndex: 1,
              sha256Prefix: 'aaaaaaaaaaaa',
            },
          ],
        },
      ],
    };
    const { container } = renderInRouter(
      <SubmissionDuplicatePageNotice
        batchId="batch-1"
        currentSubmissionId="sub-a"
        duplicatePages={sameStudentOnly}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
