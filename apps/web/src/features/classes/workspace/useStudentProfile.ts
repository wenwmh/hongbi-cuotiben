import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { User } from '@hongbi/schema';
import { api } from '@/lib/api';
import type { useClassDirectory } from './useClassDirectory';
import { useWorksheetExport } from '@/features/mistakes/WorksheetExportMenu';

export function useStudentProfile({ directory }: {
  directory: ReturnType<typeof useClassDirectory>;
}) {
  const { selectedId, activeClass } = directory;
  // 按学生穿透查看个人错题与订正档案抽屉 + 专属巩固卷打印
  const [profileStudent, setProfileStudent] = useState<User | null>(null);
  const [printMode, setPrintMode] = useState(false);
  const [printWithAnswers, setPrintWithAnswers] = useState(false);
  const [printWithStudentWrong, setPrintWithStudentWrong] = useState(false);
  const exporter = useWorksheetExport();
  const { abort: abortWorksheetExport } = exporter;

  // 退出打印模式、切换学生/班级或关闭档案抽屉时立即中止在途导出，防止跨学生误下载
  useEffect(() => {
    if (!printMode || !profileStudent) {
      abortWorksheetExport();
    }
    return abortWorksheetExport;
  }, [printMode, profileStudent?.id, selectedId, abortWorksheetExport]);

  const studentMistakesQuery = useQuery({
    queryKey: ['class-student-mistakes', selectedId, profileStudent?.id],
    queryFn: () => api.getClassStudentMistakes(selectedId!, profileStudent!.id),
    enabled: Boolean(selectedId && profileStudent?.id),
  });

  // 打开专属错题巩固卷打印模式时启用全局打印样式，确保多页自然跨 A4 打印
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (profileStudent && printMode) document.body.classList.add('hb-printing-worksheet');
    else document.body.classList.remove('hb-printing-worksheet');
    return () => {
      document.body.classList.remove('hb-printing-worksheet');
    };
  }, [profileStudent, printMode]);

  const profileData = studentMistakesQuery.data;
  const profileItems = profileData?.items ?? [];
  const studentWorksheetHeading =
    activeClass && profileStudent
      ? `${activeClass.name} · ${profileStudent.displayName || profileStudent.username} 专属错题巩固卷`
      : '学生专属错题巩固卷';

  return {
    profileStudent, setProfileStudent, printMode, setPrintMode, printWithAnswers,
    setPrintWithAnswers, printWithStudentWrong, setPrintWithStudentWrong, exporter,
    abortWorksheetExport, studentMistakesQuery, profileData, profileItems, studentWorksheetHeading,
  };
}
