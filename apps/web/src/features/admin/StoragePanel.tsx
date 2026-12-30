import { QuestionArchive } from '../bank/QuestionArchive';
import { useMutation } from '@tanstack/react-query';
import { Button, Card } from '@/components/ui/primitives';
import { adminApi } from '@/lib/adminApi';

export function StoragePanel() {
  const scan = useMutation({ mutationFn: (dryRun: boolean) => adminApi.storageOrphans(dryRun) });
  const report = scan.data;
  return (
    <Card className="space-y-3 p-5">
      <h2 className="font-display text-base font-semibold">我的题库归档</h2>
      <QuestionArchive />
      <h2 className="font-display text-base font-semibold">孤儿文件巡检</h2>
      <p className="text-sm text-[var(--ink-secondary)]">
        扫描本地存储中超过 24 小时且没有引用的文件。清理前会重新检查引用，删除后无法恢复。
      </p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={scan.isPending} onClick={() => scan.mutate(true)}>扫描文件</Button>
        {report?.dryRun && report.files > 0 && (
          <Button disabled={scan.isPending} onClick={() => scan.mutate(false)}>确认清理</Button>
        )}
      </div>
      <div role="status" className="text-sm">
        {scan.isPending && '正在核对文件引用…'}
        {report && (report.dryRun ? '可清理 ' + report.files : '已清理 ' + report.deleted) +
          ' 个文件，共 ' + report.bytes.toLocaleString() + ' 字节'}
      </div>
      {scan.error && <p role="alert">{scan.error.message}</p>}
    </Card>
  );
}
