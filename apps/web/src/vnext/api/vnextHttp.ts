import { getSessionAbortSignal } from '@/lib/sessionChanges';
import { RequestError, VersionConflict } from './client';

export const VNEXT_API_PREFIX = '/api/vnext/';

export function pathSegment(value: string): string {
  if (!value || value === '.' || value === '..') throw new RequestError(400);
  return encodeURIComponent(value);
}

export async function vnextFetchJson(
  send: typeof fetch,
  path: string,
  body?: object,
  signal?: AbortSignal,
): Promise<unknown> {
  const session = getSessionAbortSignal();
  const res = await send(VNEXT_API_PREFIX + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
    credentials: 'same-origin',
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, session]) : session,
  });
  session.throwIfAborted();
  signal?.throwIfAborted();
  if (res.status === 409) throw new VersionConflict();
  if (!res.ok) throw new RequestError(res.status);
  const mediaType = (res.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new RequestError(422);
  }
  const data: unknown = await res.json();
  session.throwIfAborted();
  signal?.throwIfAborted();
  return data;
}

export async function vnextFetchBlob(
  send: typeof fetch,
  path: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const session = getSessionAbortSignal();
  const res = await send(VNEXT_API_PREFIX + path, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, session]) : session,
  });
  session.throwIfAborted();
  signal?.throwIfAborted();
  if (res.status === 409) throw new VersionConflict();
  if (!res.ok) throw new RequestError(res.status);
  const blob = await res.blob();
  session.throwIfAborted();
  signal?.throwIfAborted();
  if (!(blob instanceof Blob) || !blob.size || !['image/png', 'image/jpeg'].includes(blob.type)) {
    throw new RequestError(422);
  }
  return blob;
}
