import { useRef, useState, type FormEvent } from 'react';
import type { Workspace } from '../api/assessment';
import { getSessionAbortSignal } from '@/lib/sessionChanges';
import { requestId } from '../api/client';
import type { Change } from './useAssessment';

function imageData(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

interface Props {
  data: Workspace;
  change: Change;
  busy: boolean;
}

export function AnswerCollection({ data, change, busy }: Props) {
  const waiting = data.participants.filter(p => !p.attempt_id && !p.exemption);
  const [student, setStudent] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const locked = useRef(false);
  const [participantId, setParticipantId] = useState(requestId);
  const disabled = busy || reading;
  const member = data.available_students?.find(item => item.id === student);
  const name = member?.name ?? label.trim();

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name || disabled) return;
    await change('participants', { participant_id: participantId, label: name, student_id: member?.id });
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || disabled) return;
    const fields = new FormData(event.currentTarget);
    const input = event.currentTarget.elements.namedItem('pages') as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    if (!files.length || files.some(file => !['image/jpeg', 'image/png'].includes(file.type)) ||
        files.reduce((sum, file) => sum + file.size, 0) > 23 * 1024 * 1024) {
      setError('请选择总计不超过 23 MB 的 JPG 或 PNG 答卷。');
      return;
    }
    setError('');
    locked.current = true;
    setReading(true);
    try {
      const session = getSessionAbortSignal();
      const pages = await Promise.all(files.map(imageData));
      session.throwIfAborted();
      await change('submissions', { participant_id: String(fields.get('person')), pages });
      setParticipantId(requestId());
      setStudent('');
      setLabel('');
    } catch {
      setError('无法读取答卷，请重新选择图片。');
    } finally {
      locked.current = false;
      setReading(false);
    }
  }

  return (
    <section className="vn-collection">
      {waiting.length ? (
        <form key="upload" onSubmit={upload}>
          <label>待交卷学生<select name="person" disabled={disabled}>
            {waiting.map(p => <option key={p.participant_id} value={p.participant_id}>{p.label}</option>)}
          </select></label>
          <label>答卷图片<input type="file" name="pages" multiple accept="image/jpeg,image/png" disabled={disabled} /></label>
          {error && <p role="alert">{error}</p>}
          <button className="vn-primary" type="submit" disabled={disabled}>上传答卷</button>
        </form>
      ) : (
        <form key="add" onSubmit={add}>
          {!!data.available_students?.length && <label>班级学生
            <select value={student} onChange={e => setStudent(e.target.value)} disabled={disabled}>
              <option value="">手动填写姓名</option>
              {data.available_students.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>}
          {!member && <label>答卷署名<input required placeholder="姓名或座号" value={label}
            onChange={e => setLabel(e.target.value)} disabled={disabled} /></label>}
          <button type="submit" className={data.participants.length ? undefined : 'vn-primary'}
            disabled={disabled || !name}>添加学生</button>
          {data.participants.some(p => p.attempt_id) &&
            <button type="button" className="vn-primary" disabled={disabled}
              onClick={() => void change('collection', { input_revision: data.input_revision, state: 'sealed' })}>
              结束收卷，开始阅卷
            </button>}
        </form>
      )}
    </section>
  );
}
