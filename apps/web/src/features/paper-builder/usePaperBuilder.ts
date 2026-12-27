import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import type { PoolQuestionView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { paperExportApi } from '@/lib/paperExportApi';
import { loadCatalog, requiresReview } from '../bank/catalog';
import { alternatives, groupQuestions, numbered, type Section } from './structure';
import { downloadWord } from './word';

export const components = ['主标题', '副标题', '考生信息栏', '装订密封线', '得分评卷栏', '注意事项'];
export const numerals = ['一', '二', '三', '四', '五'];
type Operation = { kind: 'score' | 'swap'; group: number; index?: number };

export function usePaperBuilder({
  initial,
  back,
}: {
  initial: PoolQuestionView[];
  back: (rows: PoolQuestionView[]) => void;
}) {
  const [sections, setSections] = useState(() => groupQuestions(initial));
  const [teacher, setTeacher] = useState(false);
  const [visible, setVisible] = useState(new Set(components));
  const [title, setTitle] = useState((initial[0]?.subject || '数学') + ' · 专项练习卷');
  const [subtitle, setSubtitle] = useState('课堂巩固练习');
  const [op, setOp] = useState<Operation>();
  const [points, setPoints] = useState('');
  const [notice, setNotice] = useState('请在指定区域作答，解答题须写出必要的推理和计算过程。');
  const sheet = useRef<HTMLDivElement>(null);
  const saved = useRef<{ key: string; id: string } | null>(null);
  const navigate = useNavigate();
  const client = useQueryClient();
  const items = sections.flatMap((s) => s.items);
  const pending = items.filter((i) => requiresReview(i.q));
  const group = op && sections[op.group];
  const target = op?.index != null ? group?.items[op.index] : undefined;
  const catalog = useQuery({
    queryKey: ['pool-questions', { poolStatus: 'all' }, 'replacement'],
    queryFn: ({ signal }) => loadCatalog({ poolStatus: 'all' }, signal),
    enabled: op?.kind === 'swap',
  });
  const similar =
    target && catalog.data
      ? alternatives(target.q, catalog.data.items, new Set(items.map((i) => i.q.id)))
      : [];
  const payload = numbered(items);
  const action = useMutation({
    mutationFn: async (mode: 'pdf' | 'word' | 'tex' | 'publish' | 'edit') => {
      if (mode === 'pdf') {
        await document.fonts.ready;
        await Promise.all([...sheet.current!.querySelectorAll('img')].map((img) => img.decode()));
        window.print();
        return;
      }
      if (mode === 'word') return downloadWord(sheet.current!, title);
      const body = { title: title.trim(), subject: initial[0]?.subject ?? '', items: payload };
      const key = JSON.stringify([body, items.map((i) => i.q.updatedAt)]);
      if (saved.current?.key !== key) {
        const result = await api.assemblePaper(body);
        saved.current = { key, id: result.paper.id };
        for (const k of ['papers', 'pool-questions', 'question-references'])
          void client.invalidateQueries({ queryKey: [k] });
      }
      const id = saved.current.id;
      if (mode === 'edit') return navigate('/papers/' + encodeURIComponent(id));
      if (mode === 'publish') return navigate('/batches?create=assignment&paperId=' + encodeURIComponent(id));
      const review = await paperExportApi.preflightPaperExport(id);
      if (review.missingCount) throw new Error('还有 ' + review.missingCount + ' 处缺图，请保存并校题后导出');
      await paperExportApi.downloadPaperExport(id, review.recommendedTexFormat, title, {
        showAnswers: teacher,
      });
    },
  });
  const blocked = !title.trim() || pending.length > 0 || action.isPending || !items.length;
  function changeGroup(index: number, rows: Section['items']) {
    setSections(
      sections.map((s, i) => (i === index ? { ...s, items: rows } : s)).filter((s) => s.items.length),
    );
  }
  function editScore(group: number, index?: number) {
    setPoints(index == null ? '' : String(sections[group].items[index].score));
    setOp({ kind: 'score', group, index });
  }

  return {
    back, sections, setSections, teacher, setTeacher, visible, setVisible, title, setTitle,
    subtitle, setSubtitle, op, setOp, points, setPoints, notice, setNotice, sheet, items, pending,
    group, target, catalog, similar, payload, action, blocked, changeGroup, editScore,
  };
}

export type BuilderState = ReturnType<typeof usePaperBuilder>;
