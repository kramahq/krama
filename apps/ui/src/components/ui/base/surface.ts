import type { GlassCardProps } from '@/components/liquid-glass';

/**
 * The kit's dialog is black glass on a dark page. Here it is grey: what lies on top is brighter than what is under it.
 */
const ON_TOP = '#2c2c2e';
export const DIALOG = { dark: { tintColor: ON_TOP } };

/**
 * The glass of a pane over the page (the values of the kit's own dialog): 60% white over a page frosted by 10 px. For
 * the panes the kit has no component of: the jump pane, the preview of a picture, a toast.
 */
export const PANE: Pick<GlassCardProps, 'surface' | 'tint' | 'blur' | 'optics'> = {
  surface: 'liquid',
  tint: 0.6,
  blur: 10.25,
  optics: {
    frame: true,
    borderColor: '#000000',
    borderAlpha: 0,
    frostMix: 0.89,
    frostEdge: 1.15,
    bendDepth: 0.7,
    bendCurve: 12,
    dark: { tintColor: ON_TOP, borderColor: '#ffffff', borderAlpha: 0 },
  },
};
