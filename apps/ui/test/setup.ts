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
// What the menus, selects and command list ask of a browser.
window.HTMLElement.prototype.hasPointerCapture = () => false;
window.HTMLElement.prototype.setPointerCapture = () => undefined;
window.HTMLElement.prototype.releasePointerCapture = () => undefined;
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
// The kit waits for a layer's animations before it takes the layer away; jsdom has none.
window.Element.prototype.getAnimations ??= () => [];
// jsdom hides every element with a `popover` attribute and has no way to open one. The kit only mounts a layer while it
// is open, so in tests a mounted layer is a visible one.
const popovers = document.createElement('style');
popovers.textContent = '[popover] { display: block !important; }';
document.head.append(popovers);
