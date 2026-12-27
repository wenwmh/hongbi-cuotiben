import { useSearchParams } from 'react-router-dom';
import { filters, type Filter } from './decision';

export function useReviewRoute() {
  const [params, setParams] = useSearchParams();
  const student = params.get('mode') === 'student';
  const filter = filters.find((key) => key === params.get('kind')) ?? '全部';
  function select(id: string | undefined, kind: Filter = filter, byStudent = student) {
    const next = new URLSearchParams();
    if (id) next.set('resultId', id);
    if (byStudent) next.set('mode', 'student');
    if (kind !== '全部') next.set('kind', kind);
    setParams(next, { replace: true });
  }
  return { selected: params.get('resultId'), student, filter, select };
}
