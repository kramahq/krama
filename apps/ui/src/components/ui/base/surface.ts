import type { GlassCardProps } from '@/components/liquid-glass';

/**
 * The glass of a pane over the page (the values of the kit's own dialog): 60% white, or black on a dark page, over a
 * page frosted by 10 px. For the panes the kit has no component of: the jump pane, the preview of a picture, a toast.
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
    dark: { tintColor: '#000000', borderColor: '#ffffff', borderAlpha: 0 },
  },
};
