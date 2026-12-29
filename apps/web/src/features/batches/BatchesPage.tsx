import './desk/desk.css';
import { ListChecks, X } from 'lucide-react';
import { Button } from '@/components/ui/primitives';
import { IconButton } from '@/components/ui/icon-button';
import { cn } from '@/components/ui/utils';
import { DeskFocus, DeskShortcuts } from '../desk/DeskFocus';
import { TeacherTaskActionBar, ClassAnswerDialog } from './TeacherTaskActionBar';
import { TeacherAttentionSummary } from './TeacherAttentionSummary';
import { BatchDeleteDialog } from './BatchBulkBar';
import { formatAssessmentDisplayTitle } from '../desk/useDeskSnapshot';
import { DeskFilters } from './desk/DeskFilters';
import { AssessmentLedger } from './desk/AssessmentLedger';
import { CreateDialog } from './desk/CreateDialog';
import { QuickGradeDialog } from './desk/QuickGradeDialog';
import { useDeskContext } from './desk/useDeskContext';
import { useCreationDraft } from './desk/useCreationDraft';
import { useGradingOptions } from './desk/useGradingOptions';
import { useCreationEntry } from './desk/useCreationEntry';
import { useQuickGrading } from './desk/useQuickGrading';
import { useCreateAssessment } from './desk/useCreateAssessment';
import { useCreationActions } from './desk/useCreationActions';
import { useAssessmentLedger } from './desk/useAssessmentLedger';

export { formatAssessmentDisplayTitle };

function useTeacherDesk() {
  const route = useDeskContext();
  const form = useCreationDraft();
  const options = useGradingOptions(route, form);
  const entry = useCreationEntry(route, form, options);
  const quick = useQuickGrading(route, form, options);
  const create = useCreateAssessment(route, form, options);
  const actions = useCreationActions(route, form, options, create);
  const ledger = useAssessmentLedger(route, options);
  return { route, form, options, entry, quick, create, actions, ledger };
}

export type TeacherDeskModel = ReturnType<typeof useTeacherDesk>;

export function BatchesPage() {
  const model = useTeacherDesk();
  const { navigate, filterClassId, dismissSetupBanner, me } = model.route;
  const { createOpen, classUpload, quickFiles, quickOpen } = model.form;
  const { showSetupBanner } = model.options;
  const { openCreateModal, openQuickFiles, openClassFiles } = model.entry;
  const { classMap, resultsComplete, items, reports, focus, batchManagement } = model.ledger;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <div className="flex-1 overflow-y-auto">
        <div
          data-slot="batches-centered-desk"
          className={cn(
            'mx-auto w-full max-w-[1120px] space-y-4 py-4 sm:space-y-4 sm:py-6 max-sm:[&_[data-slot=quick-grade-dropbar]]:hidden',
            batchManagement.selected.length > 0 && 'pb-32 sm:pb-24',
          )}
        >
          {reports ? (
            <h1 className="text-2xl font-semibold">讲评报告</h1>
          ) : (
            <>
              <TeacherTaskActionBar
                reviewPrimary={Boolean(focus?.remaining)}
                quickOpen={quickOpen}
                busy={createOpen || Boolean(classUpload) || Boolean(batchManagement.confirmTargets)}
                onSingle={openQuickFiles}
                onClass={openClassFiles}
                onAssignment={() => openCreateModal('assignment')}
                onCreate={() => openCreateModal()}
                renderCreateDialog={(actions) => <CreateDialog model={model} actions={actions} />}
              />
              <TeacherAttentionSummary items={items} complete={resultsComplete} />
              {focus && (
                <DeskFocus
                  focus={focus}
                  className={classMap.get(focus.row.classId ?? '')}
                  title={formatAssessmentDisplayTitle(focus.row.title, focus.row.createdAt)}
                />
              )}
            </>
          )}
          <DeskFilters model={model} />
          {showSetupBanner && (
            <div
              data-slot="empty-engine-banner"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-[13px] text-[var(--verdict-review)]"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <ListChecks className="h-4 w-4 shrink-0" />
                <span>
                  {me?.role === 'admin'
                    ? '当前尚未接入全校 AI 阅卷引擎。前往管理后台配置共享引擎后，全校教师即可开始整卷批改。'
                    : '当前尚未接入全校 AI 阅卷引擎，请联系学校管理员在管理后台配置'}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {me?.role === 'admin' && (
                  <Button
                    size="sm"
                    variant="secondary"
                    className="max-sm:min-h-[40px]"
                    onClick={() => navigate('/admin/engines')}
                  >
                    前往管理后台接入 AI 引擎 →
                  </Button>
                )}
                <IconButton
                  aria-label="暂时关闭引擎提示"
                  tooltip="暂时关闭"
                  onClick={dismissSetupBanner}
                  className="max-sm:min-h-[40px] max-sm:min-w-[40px] text-[var(--verdict-review)] hover:bg-black/5"
                >
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              </div>
            </div>
          )}

          <AssessmentLedger model={model} />
          {!reports && <DeskShortcuts classId={filterClassId} />}
        </div>
      </div>

      {reports && <CreateDialog model={model} />}
      {classUpload && <ClassAnswerDialog {...classUpload} files={quickFiles} />}

      <QuickGradeDialog model={model} />
      <BatchDeleteDialog management={batchManagement} />
    </div>
  );
}
