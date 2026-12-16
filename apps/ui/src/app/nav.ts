import type { Capabilities } from '@kramahq/contract';
import {
  Bot,
  CalendarClock,
  Cpu,
  Gauge,
  Hammer,
  Inbox,
  Laptop,
  KeyRound,
  Brain,
  Package,
  Play,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /**
   * Whether the screen exists. A screen that is still a placeholder is kept out of the menu (its route stays); turning it
   * on is changing this to `true`.
   */
  built: boolean;
  /** Whether this server offers the feature. A screen the server cannot back is not shown. */
  show: (c: Capabilities | undefined) => boolean;
  badge?: 'inbox';
  /** Only for an administrator of the organisation (the menu hides it from everyone else). */
  admin?: boolean;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

// While capabilities are loading everything shows, so the menu does not jump.
const on = (pick: (f: Capabilities['features']) => boolean) => (c: Capabilities | undefined) =>
  !c || pick(c.features);

export const NAV: NavGroup[] = [
  {
    label: 'Work',
    items: [
      {
        to: '/inbox',
        label: 'Inbox',
        icon: Inbox,
        built: true,
        show: on((f) => f.decisions),
        badge: 'inbox',
      },
      { to: '/runs', label: 'Runs', icon: Play, built: true, show: on((f) => f.runs) },
    ],
  },
  {
    label: 'Library',
    items: [
      { to: '/packs', label: 'Packs', icon: Package, built: true, show: on((f) => f.packs) },
      { to: '/agents', label: 'Agents', icon: Bot, built: true, show: on(() => true) },
      {
        to: '/memory',
        label: 'Memory',
        icon: Brain,
        built: false,
        show: on((f) => f.memory.enabled),
      },
      { to: '/studio', label: 'Studio', icon: Hammer, built: false, show: on((f) => f.builder) },
    ],
  },
  {
    label: 'Operate',
    items: [
      {
        to: '/runners',
        label: 'Machines',
        icon: Laptop,
        built: true,
        show: on(() => true),
      },
      { to: '/fleet', label: 'Fleet', icon: Cpu, built: false, show: on(() => true) },
      {
        to: '/schedules',
        label: 'Schedules',
        icon: CalendarClock,
        built: true,
        show: on((f) => f.schedules.enabled),
      },
      {
        to: '/usage',
        label: 'Usage & limits',
        icon: Gauge,
        built: true,
        show: on(() => true),
        admin: true,
      },
      {
        to: '/governance',
        label: 'Governance',
        icon: ShieldCheck,
        built: false,
        show: on(() => true),
      },
    ],
  },
  {
    label: 'Settings',
    items: [
      {
        to: '/settings/credentials',
        label: 'Credentials',
        icon: KeyRound,
        built: true,
        show: on(() => true),
        admin: true,
      },
    ],
  },
];

/** What the menu shows: screens that exist, and that this server can back. */
export const visibleItems = (
  g: NavGroup,
  c: Capabilities | undefined,
  roles: readonly string[] = [],
): NavItem[] =>
  g.items.filter(
    (i) => i.built && i.show(c) && (!i.admin || roles.includes('admin') || roles.includes('owner')),
  );
