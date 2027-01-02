import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { Submission } from '@hongbi/schema';
import { api } from '@/lib/api';
import { ClaimStudent } from '../detail/ClaimStudent';

export function GradeStudentClaim({
  batchId,
  classId,
  submission,
}: {
  batchId: string;
  classId?: string | null;
  submission: Pick<Submission, 'id' | 'batchId' | 'studentId' | 'label' | 'detectedStudentName'>;
}) {
  const rosterQuery = useQuery({
    queryKey: ['class', classId, 'students'],
    queryFn: () => api.listClassStudents(classId!),
    enabled: Boolean(classId),
  });

  if (!classId) {
    return (
      <Link
        to={`/batches/${encodeURIComponent(batchId)}?settings=class`}
        className="shrink-0 whitespace-nowrap rounded-[4px] border border-[var(--border-default)] px-2 py-0.5 text-[12px] text-[var(--ink-secondary)] hover:border-[var(--brand)] hover:text-[var(--brand)]"
      >
        关联班级
      </Link>
    );
  }

  return (
    <ClaimStudent
      sub={submission}
      students={rosterQuery.data}
      classId={classId}
      compact
    />
  );
}
