import type { OnboardResult, Submission, SubmissionPatch } from '@hongbi/schema';
import { requestJson } from './api';

export function isInternalUsername(username: string) {
  return /^roster_[a-f0-9-]{36}$/.test(username);
}

export function claimSubmission(id: string, patch: SubmissionPatch) {
  return requestJson<Submission>(`/submissions/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify(patch),
  });
}

export function addRosterNames(classId: string, names: string[]) {
  return requestJson<OnboardResult[]>(`/classes/${encodeURIComponent(classId)}/students/onboard`, {
    method: 'POST',
    body: JSON.stringify({
      internal: true, preview: false, students: names.map(displayName => ({ displayName })),
    }),
  });
}
