import type {
  AutoClaimStudentsInput,
  AutoClaimStudentsResult,
  ConfirmDraftStandardResult,
  MergeStudentResult,
  OnboardResult,
  ResolveConsensusGroupInput,
  ResolveConsensusGroupResult,
  Submission,
  SubmissionPatch,
} from '@hongbi/schema';
import { requestJson } from './api';

export function isInternalUsername(username: string) {
  return /^roster_[a-f0-9-]{36}$/.test(username);
}

export function claimSubmission(id: string, patch: SubmissionPatch) {
  return requestJson<Submission>(`/submissions/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify(patch),
  });
}

export function autoClaimBatchStudents(batchId: string, body: AutoClaimStudentsInput = { createMissing: true }) {
  return requestJson<AutoClaimStudentsResult>(`/batches/${encodeURIComponent(batchId)}/auto-claim-students`, {
    method: 'POST', body: JSON.stringify(body),
  });
}

export function confirmDraftStandard(batchId: string) {
  return requestJson<ConfirmDraftStandardResult>(`/batches/${encodeURIComponent(batchId)}/confirm-draft-standard`, {
    method: 'POST',
  });
}

export function resolveConsensusGroup(batchId: string, body: ResolveConsensusGroupInput) {
  return requestJson<ResolveConsensusGroupResult>(`/batches/${encodeURIComponent(batchId)}/resolve-consensus-group`, {
    method: 'POST', body: JSON.stringify(body),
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

export function upgradeRosterStudent(
  classId: string,
  student: { displayName: string; username: string; password?: string },
) {
  return requestJson<OnboardResult[]>(`/classes/${encodeURIComponent(classId)}/students/onboard`, {
    method: 'POST',
    body: JSON.stringify({
      internal: false,
      preview: false,
      students: [{
        displayName: student.displayName,
        username: student.username,
        ...(student.password ? { password: student.password } : {}),
      }],
    }),
  });
}

export function mergeClassStudent(classId: string, sourceId: string, targetStudentId: string) {
  return requestJson<MergeStudentResult>(
    `/classes/${encodeURIComponent(classId)}/students/${encodeURIComponent(sourceId)}/merge`,
    { method: 'POST', body: JSON.stringify({ targetStudentId }) },
  );
}
