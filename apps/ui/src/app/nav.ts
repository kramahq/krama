import type { Capabilities } from '@kramahq/contract';
import {
  Activity,
  Bot,
  CalendarClock,
  Cpu,
  Gauge,
  GitBranch,
  Hammer,
  House,
  Inbox,
  Laptop,
  KeyRound,
  Brain,
  Package,
  Play,
  Users,
  ShieldCheck,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { isAdmin } from '@/lib/roles';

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
  /**
   * Its place on a phone's bottom bar (1, 2, 4: the middle place is "New run", the last is the menu). Only the few
   * screens a person opens every day have one; the rest are one tap away, in the menu.
   */
  bar?: number;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

// While capabilities are loading everything shows, so the menu does not jump.
const on = (pick: (f: Capabilities['features']) => boolean) => (c: Capabilities | undefined) =>
  !c || pick(c.features);

/**
 * The map of the app, in the order a person meets it: the work in front of them, what that work is made from, and
 * (for the people who run the installation) what it runs on and what it costs.
 */
export const NAV: NavGroup[] = [
  {
    label: 'Work',
    items: [
      { to: '/', label: 'Home', icon: House, built: true, show: on(() => true), bar: 1 },
      {
        to: '/inbox',
        label: 'Inbox',
        icon: Inbox,
        built: true,
        show: on((f) => f.decisions),
        badge: 'inbox',
        bar: 2,
      },
      { to: '/runs', label: 'Runs', icon: Play, built: true, show: on((f) => f.runs), bar: 4 },
      {
        to: '/schedules',
        label: 'Schedules',
        icon: CalendarClock,
        built: true,
        show: on((f) => f.schedules.enabled),
      },
    ],
  },
  {
    label: 'Library',
    items: [
      { to: '/packs', label: 'Packs', icon: Package, built: true, show: on((f) => f.packs) },
      { to: '/agents', label: 'Agents', icon: Bot, built: true, show: on(() => true) },
      { to: '/tools', label: 'Tools', icon: Wrench, built: true, show: on(() => true) },
      {
        to: '/memory',
        label: 'Memory',
        icon: Brain,
        built: false,
        show: on((f) => f.memory.enabled),
      },
      { to: '/studio', label: 'Studio', icon: Hammer, built: true, show: on((f) => f.builder) },
    ],
  },
  {
    label: 'Manage',
    items: [
      { to: '/runners', label: 'Machines', icon: Laptop, built: true, show: on(() => true) },
      { to: '/health', label: 'System health', icon: Activity, built: true, show: on(() => true) },
      { to: '/fleet', label: 'Fleet', icon: Cpu, built: false, show: on(() => true) },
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
      {
        to: '/settings/credentials',
        label: 'Credentials',
        icon: KeyRound,
        built: true,
        show: on(() => true),
        admin: true,
      },
      {
        to: '/settings/people',
        label: 'People',
        icon: Users,
        built: true,
        show: on(() => true),
        admin: true,
      },
      {
        to: '/settings/git-home',
        label: 'Git home',
        icon: GitBranch,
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
): NavItem[] => g.items.filter((i) => i.built && i.show(c) && (!i.admin || isAdmin(roles)));

/** Whether an address is this item's screen, or a screen under it. Home is only itself. */
export const isCurrent = (item: NavItem, path: string): boolean =>
  item.to === '/' ? path === '/' : path === item.to || path.startsWith(`${item.to}/`);
