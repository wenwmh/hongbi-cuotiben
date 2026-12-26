import { getSessionAbortSignal } from '@/lib/sessionChanges';
import {
  assessment, commands, receipt, report, workspace,
  type Command, type Payload,
} from './assessment';
import { node, paper, question } from './library';
import { parseStudent } from './student';
import type { z } from 'zod';

export class RequestError extends Error {
  constructor(readonly status: number) {
    super('暂时无法完成，请重试。');
  }
}

export class VersionConflict extends RequestError {
  constructor() {
    super(409);
    this.name = 'VersionConflict';
  }
}

export function requestId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}

function segment(id: string) {
  if (!id || id === '.' || id === '..') throw new RequestError(400);
  return encodeURIComponent(id);
}

const create = { taxonomy: node, questions: question, papers: paper, assessments: assessment };
type Resource = keyof typeof create;
type Transport = typeof fetch;

export function createClient(send: Transport = (...args) => fetch(...args)) {
  async function read(path: string, body?: object, signal?: AbortSignal, binary = false) {
    const session = getSessionAbortSignal();
    const response = await send('/api/vnext/' + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body && JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, session]) : session,
    });
    session.throwIfAborted();
    signal?.throwIfAborted();
    if (response.status === 409) throw new VersionConflict();
    if (!response.ok) throw new RequestError(response.status);
    const data: unknown = binary ? await response.blob() : await response.json();
    session.throwIfAborted();
    signal?.throwIfAborted();
    return data;
  }

  return {
    async create<K extends Resource>(name: K, input: z.input<(typeof create)[K]>) {
      const body = create[name].parse(input);
      return receipt.required({ id: true }).parse(await read(name, body));
    },

    assessment(assessmentId: string) {
      const base = 'assessments/' + segment(assessmentId) + '/';
      return {
        async workspace(signal?: AbortSignal) {
          return workspace.parse(await read(base + 'workspace', undefined, signal));
        },
        async report(signal?: AbortSignal) {
          return report.parse(await read(base + 'report', undefined, signal));
        },
        async buildReport(input_revision: number, signal?: AbortSignal) {
          const body = report.pick({ input_revision: true }).parse({ input_revision });
          return report.parse(await read(base + 'report', body, signal));
        },
        async assignment(signal?: AbortSignal) {
          return parseStudent(await read(base + 'assignment', undefined, signal), 'assignment');
        },
        async feedback(showAnswers = false, signal?: AbortSignal) {
          return parseStudent(await read(base + 'feedback', undefined, signal), 'feedback', showAnswers);
        },
        async evidence(page: string, signal?: AbortSignal) {
          const blob = await read(base + 'pages/' + segment(page), undefined, signal, true);
          if (!(blob instanceof Blob) || !blob.size || !['image/png', 'image/jpeg'].includes(blob.type)) {
            throw new RequestError(422);
          }
          return blob;
        },
        async command<K extends Command>(name: K, input: Payload<K>, key = requestId()) {
          if (!key.trim() || new TextEncoder().encode(key).length > 128) throw new RequestError(400);
          const body = { ...commands[name].parse(input), request_id: key };
          const response = await read(base + name, body);
          const result = receipt.required({ input_revision: true }).parse(response);
          if (name === 'decisions') {
            const decision = commands.decisions.parse(input);
            const expected = decision.option_key === 'resume' ? 'pending'
              : decision.option_key === 'defer' ? 'deferred' : 'resolved';
            const reissued = expected === 'pending';
            if (!result.card_id || result.state !== expected ||
              (reissued ? result.card_id === decision.card_id : result.card_id !== decision.card_id)) {
              throw new RequestError(422);
            }
          }
          return result;
        },
      };
    },
  };
}

export const vnext = createClient();
export type AssessmentClient = ReturnType<typeof vnext.assessment>;
