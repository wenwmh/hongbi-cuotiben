import { newRequestId } from './requestId';

const key = 'hongbi-session-change';

function readVersion() {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

let version = readVersion();

export function announceSessionChange() {
  try {
    const next = newRequestId();
    window.localStorage.setItem(key, next);
    version = next;
  } catch {
    // Cookie authentication can still work when persistent storage is disabled.
  }
}

export function watchSessionChanges() {
  function checkVersion() {
    if (readVersion() !== version) window.location.reload();
  }

  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === key) checkVersion();
  }

  window.addEventListener('storage', onStorage);
  window.addEventListener('pageshow', checkVersion);
  checkVersion();
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('pageshow', checkVersion);
  };
}
