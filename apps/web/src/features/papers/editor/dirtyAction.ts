

export type PendingPaperDirtyAction =
  | { kind: 'select_question'; qid: string; shiftKey: boolean; focusPartId?: string }
  | { kind: 'navigate'; to: string }
  | { kind: 'export'; exportKind: 'tex' | 'md' | 'json'; showAnswers: boolean }
  | { kind: 'split_question'; open: () => void }
  | { kind: 'batch_taxonomy'; open: () => void }
  | { kind: 'add_question' }
  | { kind: 'open_photo_capture' }
  | { kind: 'reextract_paper' }
  | { kind: 'open_full_latex' };
