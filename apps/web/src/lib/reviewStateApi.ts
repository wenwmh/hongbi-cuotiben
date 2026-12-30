import { requestJson } from './api';

export function retryIncompleteRechecks(submissionId: string) {
  return requestJson<{ queued: number }>(`/submissions/${encodeURIComponent(submissionId)}/recheck`, {
    method: 'POST',
  });
}
