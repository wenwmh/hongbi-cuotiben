import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { AlertCircle, ArrowLeft, ArrowRight, Printer } from 'lucide-react';
import { formatQuestionHeading } from '@/lib/format';
import { WorksheetPrintBody, type PrintableWorksheetItem } from '@/features/mistakes/WorksheetPrintBody';
import { Skeleton, Switch } from '@/components/ui/controls';
import { Button, buttonVariants } from '@/components/ui/primitives';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { cn } from '@/components/ui/utils';
import { StudentMistakeHistory } from './StudentMistakeHistory';
import type { useClassDirectory } from './useClassDirectory';
import type { useStudentProfile } from './useStudentProfile';
import { WorksheetExportMenu } from '@/features/mistakes/WorksheetExportMenu';

export function StudentProfileDrawer({ directory, profile }: {
  directory: ReturnType<typeof useClassDirectory>;
  profile: ReturnType<typeof useStudentProfile>;
}) {
  const { activeClass } = directory;
  const {
    profileStudent, setProfileStudent, printMode, setPrintMode, printWithAnswers,
    setPrintWithAnswers, printWithStudentWrong, setPrintWithStudentWrong, exporter,
    abortWorksheetExport, studentMistakesQuery, profileData, profileItems, studentWorksheetHeading,
  } = profile;
  return (
    <>
      <Sheet
        open={Boolean(profileStudent)}
        onOpenChange={(open) => {
          if (!open) {
            abortWorksheetExport();
            setProfileStudent(null);
            setPrintMode(false);
            setPrintWithStudentWrong(false);
          }
        }}
      >
        <SheetContent
          title={profileStudent ? `${profileStudent.displayName || profileStudent.username} · 错题与订正档案` : '学生错题档案'}
          description={
            activeClass
              ? `${activeClass.name} · 仅统计本班测评与作业错题`
              : '仅统计本班测评与作业错题'
          }
          descriptionClassName={printMode ? 'max-sm:hidden' : undefined}
          widthClass="max-w-3xl"
          headerRight={
            profileStudent && activeClass ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {printMode ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="max-sm:min-h-[40px]"
                      onClick={() => {
                        abortWorksheetExport();
                        setPrintMode(false);
                      }}
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                      返回档案
                    </Button>
                    <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)] cursor-pointer select-none max-sm:min-h-[40px] max-sm:py-1">
                      <Switch checked={printWithAnswers} onCheckedChange={setPrintWithAnswers} />
                      <span>含答案与解析（卷末换页）</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)] cursor-pointer select-none max-sm:min-h-[40px] max-sm:py-1">
                      <input
                        type="checkbox"
                        checked={printWithStudentWrong}
                        onChange={(e) => setPrintWithStudentWrong(e.target.checked)}
                      />
                      <span>附原错解记录</span>
                    </label>
                    <WorksheetExportMenu
                      exporter={exporter}
                      title={studentWorksheetHeading}
                      source={{ questionResultIds: profileItems.map((item) => item.questionResultId) }}
                      includeAnswers={printWithAnswers}
                      includeStudentWrong={printWithStudentWrong}
                    />
                    <Button
                      size="sm"
                      variant="brand"
                      className="max-sm:min-h-[40px]"
                      onClick={() => window.print()}
                    >
                      <Printer className="h-3.5 w-3.5" />
                      打印 / 存为 PDF
                    </Button>
                  </>
                ) : (
                  <>
                    <Link
                      to={`/mistakes?view=history&classId=${encodeURIComponent(activeClass.id)}&studentId=${encodeURIComponent(profileStudent.id)}`}
                      className={cn(
                        buttonVariants({ variant: 'secondary', size: 'sm' }),
                        'max-sm:min-h-[40px]',
                      )}
                    >
                      个人历史错题本
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                    <Link
                      to={`/mistakes?classId=${encodeURIComponent(activeClass.id)}&studentId=${encodeURIComponent(profileStudent.id)}`}
                      className={cn(
                        buttonVariants({ variant: 'secondary', size: 'sm' }),
                        'max-sm:min-h-[40px]',
                      )}
                    >
                      在高频错题查看
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                    <Button
                      size="sm"
                      variant="brand"
                      loading={studentMistakesQuery.isLoading}
                      disabled={!studentMistakesQuery.isLoading && profileItems.length === 0}
                      className="max-sm:min-h-[40px]"
                      onClick={() => setPrintMode(true)}
                    >
                      <Printer className="h-3.5 w-3.5" />
                      打印错题巩固卷
                    </Button>
                  </>
                )}
              </div>
            ) : null
          }
        >
          {studentMistakesQuery.isLoading ? (
            <div className="space-y-3 p-5">
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-28 w-full" />
              <Skeleton className="h-28 w-full" />
            </div>
          ) : studentMistakesQuery.isError ? (
            <div className="flex flex-col items-center justify-center gap-3 px-5 py-12 text-center text-xs text-[var(--verdict-wrong)]">
              <AlertCircle className="h-6 w-6" />
              <p>加载学生错题档案失败：{(studentMistakesQuery.error as Error).message}</p>
              <Button
                size="sm"
                variant="secondary"
                className="max-sm:min-h-[40px]"
                onClick={() => void studentMistakesQuery.refetch()}
              >
                重试
              </Button>
            </div>
          ) : !profileData ? null : printMode ? (
            <StudentWorksheet profile={profile} />
          ) : (
            <StudentMistakeHistory profile={profile} />
          )}
        </SheetContent>
      </Sheet>

      {/* 学生专属错题巩固卷打印 Portal */}
      {typeof document !== 'undefined' &&
        profileStudent &&
        printMode &&
        profileData &&
        createPortal(
          <div className="print-only-worksheet">
            <StudentWorksheet profile={profile} isPrintPortal />
          </div>,
          document.body,
        )}
    </>
  );
}

function StudentWorksheet({ profile, isPrintPortal = false }: {
  profile: ReturnType<typeof useStudentProfile>;
  isPrintPortal?: boolean;
}) {
  const { profileItems, profileData, studentWorksheetHeading, printWithAnswers, printWithStudentWrong } = profile;
  if (!profileData) return null;
  return (
    <WorksheetPrintBody
      heading={studentWorksheetHeading}
      subtitle={`共 ${profileItems.length} 题 · 学生：${profileData.displayName || profileData.studentUsername} · 日期：____________`}
      items={profileItems.map(
        (item): PrintableWorksheetItem => ({
          key: isPrintPortal ? `print-stu-${item.questionResultId}` : item.questionResultId,
          title: item.title,
          metaLabel: `（${item.batchTitle} · ${formatQuestionHeading(item.questionNo)}）`,
          questionId: item.questionId,
          stemLatex: item.stemLatex,
          figureImageUrl: item.figureImageUrl,
          figureSvg: item.figureSvg,
          figureMode: item.figureMode,
          figureKind: item.figureKind,
          structuredOptions: item.structuredOptions,
          optionsJson: item.optionsJson,
          optionLayout: item.optionLayout,
          parts: item.parts,
          studentWrongLatex: printWithStudentWrong ? item.studentWrongLatex : undefined,
          studentWrongLabel: '原错解',
          analysisLatex: item.analysisLatex,
        }),
      )}
      includeAnswers={printWithAnswers}
      includeStudentWrong={printWithStudentWrong}
      isPrintPortal={isPrintPortal}
    />
  );
}
