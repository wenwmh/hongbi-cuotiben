import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Plus } from 'lucide-react';
import { z } from 'zod';
import { pathSegment, vnextFetchJson } from '../api/vnextHttp';
import { requestId } from '../api/client';
import '../styles/workspace.css';
import '../styles/vnext-pages.css';
import '../styles/assessments.css';

const choice = z.object({ id: z.string().min(1), name: z.string() });
const home = z.object({
  terms: z.array(choice.extend({ is_current: z.boolean() })),
  classes: z.array(choice),
  assessments: z.array(z.object({
    assessment_id: z.string().min(1),
    title: z.string(),
    category: z.enum(['homework', 'exit_ticket', 'midterm', 'final', 'drill']),
    term_name: z.string(),
    class_name: z.string().nullish(),
    submission_count: z.int().nonnegative(),
    pending_decisions: z.int().nonnegative(),
  })),
});
const categories = {
  homework: '平时作业', exit_ticket: '出门考', midterm: '期中考', final: '期末考', drill: '巩固练习',
};
const queryKey = ['vnext', 'assessments'];

function CreateForm({ data, close }: { data: z.infer<typeof home>; close: () => void }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const queries = useQueryClient();
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [title, setTitle] = useState('');
  const [id] = useState(requestId);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim() || locked.current) return;
    locked.current = true;
    setBusy(true);
    setFailed(false);
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const result = await vnextFetchJson(fetch, 'assessments', { ...fields, title: title.trim(), id });
      const created = z.object({ id: z.string().min(1) }).parse(result);
      void queries.invalidateQueries({ queryKey });
      await navigate(`/assessments/${pathSegment(created.id)}`);
    } catch {
      locked.current = false;
      setFailed(true);
      setBusy(false);
      void queries.invalidateQueries({ queryKey });
    }
  }

  return (
    <form className="vn-create" onSubmit={submit}>
      <label>标题<input required maxLength={120} placeholder="例如，一元二次方程随堂练习"
        value={title} onChange={event => setTitle(event.target.value)} disabled={busy} /></label>
      <label>类型<select name="category" disabled={busy}>
        <option value="homework">平时作业</option>
        <option value="exit_ticket">出门考</option>
      </select></label>
      <label>季度<select name="term_id" required disabled={busy} defaultValue={data.terms.find(t => t.is_current)?.id}>
        {data.terms.map(term => <option key={term.id} value={term.id}>{term.name}</option>)}
      </select></label>
      <label>班级<select name="class_id" defaultValue={params.get('classId') ?? ''} disabled={busy}>
        <option value="">暂不指定班级</option>
        {data.classes.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select></label>
      {failed && <p role="alert" className="vn-alert">创建结果未确认，请查看下方列表或重试。</p>}
      <footer>
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className="vn-primary" type="submit" disabled={busy || !title.trim() || !data.terms.length}>
          {busy ? '正在创建…' : '创建并进入阅卷'}
        </button>
      </footer>
    </form>
  );
}

export function VNextAssessmentsHomePage() {
  const [params] = useSearchParams();
  const [creating, setCreating] = useState(params.get('create') === 'assignment');
  const { data, isError, refetch } = useQuery({
    queryKey,
    queryFn: async ({ signal }) => home.parse(await vnextFetchJson(fetch, 'assessments', undefined, signal)),
    refetchOnMount: 'always',
    retry: false,
  });

  return (
    <section className="vn-workspace">
      <div className="vn-page-body vn-home">
        <header>
          <h1>作业与阅卷</h1>
          {!creating && <button type="button" className="vn-primary" disabled={!data}
            onClick={() => setCreating(true)}><Plus size={16} />新建作业 / 阅卷</button>}
        </header>
        {isError ? <div className="vn-alert" role="alert">暂时无法读取作业。 <button type="button"
          onClick={() => void refetch()}>重新加载</button></div> :
          !data && <p role="status">正在读取作业…</p>}
        {data && creating && <CreateForm data={data} close={() => setCreating(false)} />}
        {data && !creating && !data.assessments.length && (
          <div className="vn-empty">
            <h2>还没有作业</h2>
            <p>点击「新建作业 / 阅卷」开始第一次阅卷，也可以先去题库选题。</p>
            <Link to="/library">前往题库</Link>
          </div>
        )}
        {data && data.assessments.length > 0 && <ul>
          {data.assessments.map(item => (
            <li key={item.assessment_id}>
              <Link to={`/assessments/${pathSegment(item.assessment_id)}`}>
                <div>
                  <strong>{item.title}</strong>
                  <span>{categories[item.category]} · {item.term_name} · {item.class_name || '未指定班级'}</span>
                </div>
                <div>
                  <b>{item.pending_decisions} 待裁决</b>
                  <span>已交 {item.submission_count} 份</span>
                </div>
                <ChevronRight size={16} />
              </Link>
            </li>
          ))}
        </ul>}
      </div>
    </section>
  );
}

export { VNextAssessmentsHomePage as Component };
