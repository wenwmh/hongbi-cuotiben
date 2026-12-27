import { useEffect, useRef, useState } from 'react';
import type { MistakeView } from '@hongbi/schema';
import { api } from '@/lib/api';
import { resolveAllowedMimeAsync } from '@/lib/files';
import { useToast } from '@/app/providers';
import {
  MAX_HINT_IMAGES,
  normalizeImageToJpeg,
  type HintImageAttachment,
  type HintTurn,
} from './MistakeHintChatModal';

import { isSilentRequestError } from './clusters';
import type { Dispatch, SetStateAction, RefObject } from 'react';

export function useMistakeHints(
  mistake: MistakeView,
  activeIdRef: RefObject<string>,
  setTeacherNoteText: Dispatch<SetStateAction<string>>,
) {
  const { push } = useToast();
  const [hintChatOpen, setHintChatOpen] = useState(false);
  const [hintTurns, setHintTurns] = useState<HintTurn[]>([]);
  const [hintInput, setHintInput] = useState('');
  const [hintImages, setHintImages] = useState<HintImageAttachment[]>([]);
  const [hintPending, setHintPending] = useState(false);
  const hintImagesRef = useRef<HintImageAttachment[]>(hintImages);
  hintImagesRef.current = hintImages;
  const hintAbortRef = useRef<AbortController | null>(null);
  const hintPendingRef = useRef(false);
  const hintSeqRef = useRef(0);

  const abortActiveHint = () => {
    hintSeqRef.current += 1;
    hintPendingRef.current = false;
    if (hintAbortRef.current) {
      hintAbortRef.current.abort();
      hintAbortRef.current = null;
    }
    setHintPending(false);
  };

  useEffect(() => {
    return () => {
      hintSeqRef.current += 1;
      hintAbortRef.current?.abort();
      hintAbortRef.current = null;
    };
  }, []);

  const runHintRequest = async (vars: {
    level: 1 | 2 | 3;
    previousHints: string[];
    studentAttempt?: string;
    studentImages?: string[];
    rollbackImages?: HintImageAttachment[];
    history: { role: 'student' | 'tutor'; text: string }[];
  }) => {
    if (hintPendingRef.current) return;
    hintPendingRef.current = true;
    hintAbortRef.current?.abort();
    const controller = new AbortController();
    hintAbortRef.current = controller;
    const seq = ++hintSeqRef.current;
    const reqMistakeId = mistake.id;
    setHintPending(true);
    try {
      const res = await api.getMistakeHint(
        reqMistakeId,
        {
          level: vars.level,
          previousHints: vars.previousHints,
          studentAttempt: vars.studentAttempt,
          studentImages: vars.studentImages,
          history: vars.history,
        },
        { signal: controller.signal },
      );
      if (hintSeqRef.current !== seq || activeIdRef.current !== reqMistakeId) return;
      setHintTurns((prev) => [
        ...prev,
        {
          id: `tutor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: 'tutor',
          text: res.hint,
          level: res.level,
          aiGenerated: res.aiGenerated,
          stepStatus: res.stepStatus,
          nextPrompt: res.nextPrompt,
          fromAttempt: Boolean(vars.studentAttempt || vars.studentImages?.length),
        },
      ]);
    } catch (err) {
      if (hintSeqRef.current !== seq || activeIdRef.current !== reqMistakeId) return;
      if (isSilentRequestError(err)) return;
      const hadAttempt = Boolean(vars.studentAttempt || vars.studentImages?.length);
      if (hadAttempt) {
        setHintTurns((prev) => {
          const last = prev.at(-1);
          if (last?.role === 'student') return prev.slice(0, -1);
          return prev;
        });
        if (vars.studentAttempt) setHintInput((cur) => cur || vars.studentAttempt || '');
        if (vars.rollbackImages?.length) {
          setHintImages((cur) => (cur.length ? cur : vars.rollbackImages ?? []));
        }
      }
      push((err as Error).message || '获取辅导提示失败', 'error');
    } finally {
      if (hintAbortRef.current === controller) {
        hintAbortRef.current = null;
      }
      if (hintSeqRef.current === seq) {
        hintPendingRef.current = false;
        setHintPending(false);
      }
    }
  };

  const guidanceCount = hintTurns.filter((t) => t.role === 'tutor' && !t.fromAttempt).length;
  const latestTutorTurn = [...hintTurns].reverse().find((t) => t.role === 'tutor');
  const isSolvedInHint = latestTutorTurn?.stepStatus === 'solved';

  const serializeHistoryAndOlderHints = (turns: HintTurn[]) => {
    const windowStart = Math.max(0, turns.length - 16);
    const history = turns.slice(windowStart).map((t) => {
      if (t.role === 'student') {
        const imgPrefix = t.images?.length ? `[附草稿图片 ${t.images.length} 张]` : '';
        const text = [imgPrefix, t.text.trim()].filter(Boolean).join(' ').slice(0, 4000);
        return { role: 'student' as const, text: text || '[草稿图片]' };
      }
      return { role: 'tutor' as const, text: t.text.trim().slice(0, 4000) || '[辅导提示]' };
    });
    const inHistoryTutor = new Set(history.filter((h) => h.role === 'tutor').map((h) => h.text));
    const previousHints = turns
      .slice(0, windowStart)
      .filter((t) => t.role === 'tutor')
      .map((t) => t.text.trim().slice(0, 4000))
      .filter((text) => Boolean(text) && !inHistoryTutor.has(text))
      .slice(-8);
    return { history, previousHints };
  };

  const requestNextHint = () => {
    if (hintPending || hintPendingRef.current) return;
    const nextLevel = Math.min(3, guidanceCount + 1) as 1 | 2 | 3;
    const { history, previousHints } = serializeHistoryAndOlderHints(hintTurns);
    void runHintRequest({
      level: nextLevel,
      previousHints,
      history,
    });
  };

  const handleAddHintImageFiles = async (files: File[]) => {
    const reqMistakeId = mistake.id;
    const imageFiles: File[] = [];
    for (const f of files) {
      if (f.type && f.type.startsWith('image/')) {
        imageFiles.push(f);
        continue;
      }
      const detected = await resolveAllowedMimeAsync(f);
      if (detected && detected !== 'application/pdf') {
        imageFiles.push(f);
      }
    }
    if (imageFiles.length === 0) {
      push('仅支持上传图片格式（JPG / PNG / WebP 等）', 'error');
      return;
    }
    const batch = imageFiles.slice(0, MAX_HINT_IMAGES);
    const exceededBatch = imageFiles.length > MAX_HINT_IMAGES;
    const converted: HintImageAttachment[] = [];
    for (const file of batch) {
      try {
        converted.push(await normalizeImageToJpeg(file));
      } catch (err) {
        if (activeIdRef.current === reqMistakeId) {
          push((err as Error).message || '图片处理失败', 'error');
        }
      }
    }
    if (activeIdRef.current !== reqMistakeId || converted.length === 0) return;
    const currentLen = hintImagesRef.current.length;
    setHintImages((prev) => {
      const remaining = Math.max(0, MAX_HINT_IMAGES - prev.length);
      if (remaining <= 0) return prev;
      return [...prev, ...converted.slice(0, remaining)];
    });
    if (exceededBatch || currentLen + converted.length > MAX_HINT_IMAGES) {
      push(`单次最多附 ${MAX_HINT_IMAGES} 张草稿图片，超出部分已忽略`, 'info');
    }
  };

  const submitHintAttempt = () => {
    const attempt = hintInput.trim().slice(0, 4000);
    const attached = hintImages;
    if ((!attempt && attached.length === 0) || hintPending || hintPendingRef.current) return;
    const { history, previousHints } = serializeHistoryAndOlderHints(hintTurns);
    const currentLevel = Math.max(1, Math.min(3, guidanceCount || 1)) as 1 | 2 | 3;
    setHintInput('');
    setHintImages([]);
    setHintTurns((prev) => [
      ...prev,
      {
        id: `student-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'student',
        text: attempt,
        images: attached.length ? attached : undefined,
      },
    ]);
    void runHintRequest({
      level: currentLevel,
      previousHints,
      studentAttempt: attempt || undefined,
      studentImages: attached.length ? attached.map((img) => img.base64) : undefined,
      rollbackImages: attached,
      history,
    });
  };

  const openHintChat = () => {
    setHintChatOpen(true);
    if (hintTurns.length === 0 && !hintPending) {
      requestNextHint();
    }
  };

  const closeHintChat = () => {
    abortActiveHint();
    setHintChatOpen(false);
  };

  const resetHintChat = () => {
    abortActiveHint();
    setHintTurns([]);
    setHintInput('');
    setHintImages([]);
  };

  const applyHintStepsToNote = () => {
    abortActiveHint();
    const steps = hintTurns
      .filter((t) => t.role === 'student')
      .map((t) => t.text.trim())
      .filter(Boolean)
      .join('\n');
    if (steps) {
      setTeacherNoteText((prev) => (prev.trim() ? `${prev.trim()}\n${steps}` : steps));
      push('已将推导步骤填入教师讲评批注栏', 'success');
    } else {
      push('可在下方教师讲评批注栏补充讲评要点', 'info');
    }
    setHintChatOpen(false);
  };

  return {
    hintChatOpen, setHintChatOpen, hintTurns, hintInput, setHintInput, hintImages, setHintImages,
    hintPending, abortActiveHint, guidanceCount, latestTutorTurn, isSolvedInHint, requestNextHint,
    handleAddHintImageFiles, submitHintAttempt, openHintChat, closeHintChat, resetHintChat,
    applyHintStepsToNote,
  };
}
