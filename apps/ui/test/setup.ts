import { afterEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// The default wait of one second is too short on a loaded CI machine; a found element still returns at once.
configure({ asyncUtilTimeout: 10_000 });

afterEach(() => cleanup());

// jsdom has no layout or media queries; the app only needs these to exist.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    onchange: null,
    dispatchEvent: () => false,
  }),
});
window.HTMLElement.prototype.scrollIntoView = () => undefined;
