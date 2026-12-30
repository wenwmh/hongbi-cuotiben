import { useState } from 'react';
import { Plus, Users } from 'lucide-react';
import { Button, EmptyState } from '@/components/ui/primitives';
import { ClassTabs } from './workspace/ClassTabs';
import { CreateClassDialog } from './workspace/CreateClassDialog';
import { ClassHeader } from './workspace/ClassHeader';
import { StudentRoster } from './workspace/StudentRoster';
import { RosterRemovalDialogs } from './workspace/RosterRemovalDialogs';
import { RefreshCodeDialog } from './workspace/RefreshCodeDialog';
import { ActivationImportDialog } from './workspace/ActivationImportDialog';
import { StudentProfileDrawer } from './workspace/StudentProfileDrawer';
import { useClassDirectory } from './workspace/useClassDirectory';
import { useStudentProfile } from './workspace/useStudentProfile';
import { useClassRoster } from './workspace/useClassRoster';
import { useClassInvite } from './workspace/useClassInvite';
import { useActivationImport } from './workspace/useActivationImport';

export function ClassesPage() {
  const directory = useClassDirectory();
  const [loginClass, setLoginClass] = useState<string>();
  const profile = useStudentProfile({ directory });
  const roster = useClassRoster({ directory, profile });
  const invite = useClassInvite();
  const activation = useActivationImport({ directory });
  const { setCreateOpen, setCreateNameError, setCreateFormError, activeClass } = directory;
  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[var(--bg-canvas)]">
      <div
        data-slot="classes-centered-desk"
        className="mx-auto w-full max-w-[1120px] flex-1 space-y-5 px-4 py-6 sm:px-6 sm:py-8"
      >
        {/* 1. 一级页头 */}
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="font-display text-[22px] sm:text-[24px] font-semibold tracking-tight text-[var(--ink-primary)]">
              班级与花名册
            </h1>
            <p className="mt-1 text-[13.5px] sm:text-[14px] text-[var(--ink-secondary)]">
              录入学生名单，关联答卷后即可按学生查看历史错题。
            </p>
          </div>
        </header>
        <ClassTabs directory={directory} />
        {!activeClass ? (
          <div className="py-10">
            <EmptyState
              icon={<Users className="h-7 w-7" />}
              title="选择或新建一个班级"
              description="创建班级后，粘贴学生姓名即可建立本班花名册。"
              action={
                <Button
                  variant="primary"
                  className="max-sm:min-h-[40px]"
                  onClick={() => {
                    setCreateNameError(undefined);
                    setCreateFormError(undefined);
                    setCreateOpen(true);
                  }}
                >
                  <Plus className="h-4 w-4" />
                  新建首个班级
                </Button>
              }
            />
          </div>
        ) : (
          <div data-slot="classes-detail-pane" className="space-y-5">
            <ClassHeader directory={directory} invite={invite} activation={activation}
              key={activeClass.id} showLogin={loginClass === activeClass.id} onLoginToggle={open => setLoginClass(open ? activeClass.id : undefined)} />
            <StudentRoster directory={directory} profile={profile} roster={roster} showLogin={loginClass === activeClass.id} />
          </div>
        )}
      </div>
      <StudentProfileDrawer directory={directory} profile={profile} />
      <CreateClassDialog directory={directory} />
      <ActivationImportDialog directory={directory} activation={activation} />
      <RefreshCodeDialog directory={directory} invite={invite} />
      <RosterRemovalDialogs directory={directory} roster={roster} />
    </div>
  );
}
