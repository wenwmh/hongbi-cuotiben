import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

configure({ asyncUtilTimeout: 5000 });

if (typeof window !== 'undefined') {
  if (!window.ResizeObserver) {
    window.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!window.matchMedia) {
    window.matchMedia = (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList;
  }
  if (typeof Element !== 'undefined') {
    if (!Element.prototype.hasPointerCapture) {
      Element.prototype.hasPointerCapture = () => false;
    }
    if (!Element.prototype.setPointerCapture) {
      Element.prototype.setPointerCapture = () => {};
    }
    if (!Element.prototype.releasePointerCapture) {
      Element.prototype.releasePointerCapture = () => {};
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
  }
  if (typeof globalThis.Request === 'function' && typeof AbortController === 'function') {
    try {
      new Request('http://localhost/', { signal: new AbortController().signal });
    } catch {
      const NativeRequest = globalThis.Request;
      globalThis.Request = new Proxy(NativeRequest, {
        construct(target, args, newTarget) {
          try {
            return Reflect.construct(target, args, newTarget);
          } catch (err) {
            if (err instanceof TypeError && args[1] && typeof args[1] === 'object' && 'signal' in args[1]) {
              const { signal: _compatSignal, ...rest } = args[1] as RequestInit;
              return Reflect.construct(target, [args[0], rest], newTarget);
            }
            throw err;
          }
        },
      });
    }
  }
}

afterEach(() => {
  cleanup();
});
