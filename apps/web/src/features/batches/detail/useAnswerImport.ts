import { useRef, useState } from 'react';
import { useBatchUploads } from '../../desk/useBatchUploads';
import type { useBatchDetail } from './useBatchDetail';

export function useAnswerImport({ detail, overlayOpen }: {
  overlayOpen: boolean;
  detail: ReturnType<typeof useBatchDetail>;
}) {
  const { batchId, assignmentDetail, isUploadBatch, assignmentReady, batch } = detail;
  const singleFileInputRef = useRef<HTMLInputElement>(null);
  const multiFileInputRef = useRef<HTMLInputElement>(null);
  const zipFileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const uploadDropzoneRef = useRef<HTMLDivElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [manualUploadExpanded, setManualUploadExpanded] = useState(false);
  const uploads = useBatchUploads({
    batchId, batch, assignmentDetail, assignmentReady, uploadDropzoneRef,
    overlayOpen,
  });

  const showUploadDropzone = isUploadBatch || manualUploadExpanded || uploads.uploading;

  return {
    singleFileInputRef, multiFileInputRef, zipFileInputRef, folderInputRef, uploadDropzoneRef,
    dragOver, setDragOver, setManualUploadExpanded, showUploadDropzone,
    ...uploads,
  };
}
