import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import {
  Check,
  ChevronsUpDown,
  FolderKanban,
  Laptop,
  LogOut,
  Menu as MenuIcon,
  Moon,
  Plus,
  Search,
  Sun,
  WifiOff,
  X,
} from 'lucide-react';
import { useEffect, useState, type CSSProperties } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { chooseOrg, signOut } from '@/api/auth';
import { endSession } from '@/api/session';
import { useLiveStatus } from '@/api/live';
import { useCapabilities, useDecisions, useMe } from '@/api/queries';
import { PopoverPanel, useModal, usePopover } from '@/components/ui/overlay';
import { IconButton, Kbd } from '@/components/ui/primitives';
import { cn } from '@/lib/cn';
import { CommandPalette } from './command';
import { NAV, isCurrent, visibleItems } from './nav';
import { ALL_PROJECTS, useProject } from './project';
import { useTheme, type ThemeChoice } from './theme';

/*
 * The frame around every screen. The navigation is written once and laid out three ways by the width of the window:
 * a bar along the bottom of a phone, a rail of icons on a tablet, a full sidebar on a desktop. The classes named
 * `nav-*` are what styles.css rearranges; nothing is rendered twice.
 */

function Brand() {
  return (
    <Link
      to="/"
      className="nav-brand flex items-center gap-2.5 rounded-control px-1.5 py-1 no-underline"
    >
      <span
        className="grid size-7 shrink-0 place-items-center rounded-lg bg-ink text-bg"
        aria-hidden
      >
        <svg
          viewBox="0 0 32 32"
          className="size-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M10 8v16M10 16l9-8M10 16l9 8" />
        </svg>
      </span>
      <span className="nav-wordmark text-[17px] font-semibold tracking-[-0.02em] text-ink">
        Krama
      </span>
    </Link>
  );
}

function ProjectSwitcher() {
  const { selected, project, projects, select, enabled } = useProject();
  const { open, setOpen, ref } = usePopover();
  if (!enabled) return null;
  return (
    <div ref={ref} className="nav-project relative">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Switch project"
        title="Switch project"
        className="flex h-10 w-full items-center gap-2.5 rounded-control border border-line2 bg-raised px-2.5 text-left transition-colors duration-150 hover:bg-hover"
      >
        <FolderKanban className="size-4 shrink-0 text-ink3" aria-hidden />
        <span className="nav-label min-w-0 flex-1 truncate text-sm font-medium">
          {project?.name ?? 'All projects'}
        </span>
        <ChevronsUpDown className="nav-label size-4 shrink-0 text-ink3" aria-hidden />
      </button>
      {open && (
        <PopoverPanel className="min-w-60">
          {[
            { id: ALL_PROJECTS, name: 'All projects', description: 'Everything you can see' },
            ...projects,
          ].map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitemradio"
              aria-checked={p.id === selected}
              onClick={() => {
                select(p.id);
                setOpen(false);
              }}
              className="flex min-h-10 w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-150 hover:bg-hover"
            >
              <Check
                className={cn(
                  'mt-0.5 size-4 shrink-0',
                  p.id === selected ? 'text-ink' : 'text-transparent',
                )}
                aria-hidden
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium">{p.name}</span>
                {'description' in p && p.description && (
                  <span className="block truncate text-[13px] text-ink3">{p.description}</span>
                )}
              </span>
            </button>
          ))}
        </PopoverPanel>
      )}
    </div>
  );
}

/** A place on the phone's bottom bar; ignored at every other width. */
const barPlace = (n: number | undefined): CSSProperties | undefined =>
  n === undefined ? undefined : ({ '--bar-order': n } as CSSProperties);

function Nav({ onNavigate }: { onNavigate?: () => void }) {
  const caps = useCapabilities();
  const me = useMe();
  const pending = useDecisions({ status: ['pending'], limit: 1 });
  const count = pending.data?.total ?? pending.data?.items.length ?? 0;
  const path = useRouterState({ select: (s) => s.location.pathname });
  return (
    <nav
      aria-label="Main"
      className="nav-list scroll-thin -mx-1 flex flex-1 flex-col gap-5 overflow-y-auto px-1 py-1"
    >
      {NAV.map((g) => {
        const items = visibleItems(g, caps.data, me.data?.roles);
        if (items.length === 0) return null;
        return (
          <div key={g.label} className="nav-group flex flex-col gap-0.5">
            <div className="nav-group-label label px-2.5 pb-1.5">{g.label}</div>
            {items.map((i) => {
              const active = isCurrent(i, path);
              return (
                <Link
                  key={i.to}
                  to={i.to}
                  onClick={onNavigate}
                  aria-current={active ? 'page' : undefined}
                  data-bar={i.bar === undefined ? '0' : '1'}
                  style={barPlace(i.bar)}
                  className={cn(
                    'nav-item relative flex h-9 items-center gap-2.5 rounded-control px-2.5 text-sm no-underline transition-colors duration-150',
                    active
                      ? 'bg-hover font-medium text-ink'
                      : 'text-ink2 hover:bg-hover hover:text-ink',
                  )}
                >
                  <span className="nav-icon grid shrink-0 place-items-center">
                    <i.icon className="size-[18px]" aria-hidden />
                  </span>
                  <span className="nav-label min-w-0 flex-1 truncate">{i.label}</span>
                  {i.badge === 'inbox' && count > 0 && (
                    // Amber, because it counts what is waiting for a person.
                    <span
                      className="nav-badge measured grid h-5 min-w-5 place-items-center rounded-full bg-accent px-1.5 text-xs font-medium text-accent-ink"
                      aria-label={`${count} waiting for you`}
                    >
                      {count}
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        );
      })}
    </nav>
  );
}

function ConnectionStatus() {
  const { status, reason } = useLiveStatus();
  const map = {
    live: { dot: 'bg-ok', label: 'Live' },
    connecting: { dot: 'bg-ink3', label: 'Connecting…' },
    reconnecting: { dot: 'bg-warn', label: 'Reconnecting…' },
    disconnected: { dot: 'bg-bad', label: 'Offline' },
  } as const;
  const s = map[status];
  return (
    <div
      className="flex items-center gap-2 px-2 text-[13px] text-ink2"
      role="status"
      title={reason}
    >
      <span
        className={cn('size-2 rounded-full', s.dot, status === 'reconnecting' && 'skeleton')}
        aria-hidden
      />
      {s.label}
    </div>
  );
}

/**
 * On a phone or a tablet the sidebar's status line is inside the menu, so a lost connection is said here instead:
 * what is on screen may be out of date, and nobody should have to open a menu to learn that.
 */
function ConnectionNotice() {
  const { status } = useLiveStatus();
  if (status !== 'reconnecting' && status !== 'disconnected') return null;
  return (
    <div className="flex items-center gap-2 border-b border-line bg-panel px-4 py-2 text-[13px] text-ink2 lg:hidden">
      <WifiOff className="size-4 shrink-0 text-warn" aria-hidden />
      {status === 'reconnecting'
        ? 'Connection lost. Trying again, what you see may be out of date'
        : 'No connection to the server. What you see may be out of date'}
    </div>
  );
}

const THEMES: { value: ThemeChoice; icon: typeof Sun; label: string }[] = [
  { value: 'system', icon: Laptop, label: 'System' },
  { value: 'light', icon: Sun, label: 'Light' },
  { value: 'dark', icon: Moon, label: 'Dark' },
];

/** Shown to a person who belongs to several organisations: the one the app acts in. */
function OrgSwitcher() {
  const me = useMe();
  const qc = useQueryClient();
  const orgs = me.data?.organizations ?? [];
  if (orgs.length < 2 || !me.data) return null;
  return (
    <label className="flex items-center gap-2 px-2 text-[13px]">
      <span className="text-ink3">Organisation</span>
      <select
        value={me.data.orgId}
        onChange={(e) => {
          chooseOrg(e.target.value);
          void qc.resetQueries();
        }}
        className="min-w-0 flex-1"
      >
        {orgs.map((o) => (
          <option key={o.orgId} value={o.orgId}>
            {o.orgId}
          </option>
        ))}
      </select>
    </label>
  );
}

function Footer() {
  const me = useMe();
  const [theme, setTheme] = useTheme();
  return (
    <div className="nav-foot flex flex-col gap-3 border-t border-line pt-3">
      <ConnectionStatus />
      <OrgSwitcher />
      <div className="flex items-center gap-2 px-1">
        <span
          className="grid size-7 shrink-0 place-items-center rounded-full bg-hover text-[13px] font-medium"
          aria-hidden
        >
          {me.data?.name.slice(0, 1).toUpperCase() ?? ''}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm">{me.data?.name ?? 'Signing in…'}</span>
        <IconButton label="Sign out" onClick={() => void signOut(endSession)}>
          <LogOut aria-hidden />
        </IconButton>
      </div>
      <div
        role="radiogroup"
        aria-label="Theme"
        className="grid grid-cols-3 gap-0.5 rounded-control border border-line bg-bg p-0.5"
      >
        {THEMES.map((t) => (
          <button
            key={t.value}
            type="button"
            role="radio"
            aria-checked={theme === t.value}
            aria-label={t.label}
            title={t.label}
            onClick={() => setTheme(t.value)}
            className={cn(
              'grid h-7 place-items-center rounded-md transition-colors duration-150 pointer-coarse:h-9',
              theme === t.value
                ? 'border border-line2 bg-raised text-ink'
                : 'border border-transparent text-ink3 hover:text-ink',
            )}
          >
            <t.icon className="size-4" aria-hidden />
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Everything the navigation holds. `frame` is the copy that is always on screen and follows the width of the window;
 * without it this is the full list, as the menu shows it.
 */
function Sidebar({
  frame,
  onNavigate,
  onMenu,
  onJump,
}: {
  frame?: boolean;
  onNavigate?: () => void;
  onMenu?: () => void;
  onJump: () => void;
}) {
  return (
    <div className="nav-root flex h-full flex-col gap-3 p-3" data-nav={frame ? 'frame' : 'full'}>
      <Brand />
      <ProjectSwitcher />
      <Link
        to="/runs/new"
        onClick={onNavigate}
        style={barPlace(3)}
        className="nav-new flex h-10 items-center justify-center gap-2 rounded-control bg-ink text-sm font-medium text-bg no-underline transition-[opacity,transform] duration-150 ease-out hover:opacity-90 active:translate-y-px"
      >
        <span className="nav-icon grid shrink-0 place-items-center">
          <Plus className="size-[18px]" aria-hidden />
        </span>
        <span className="nav-label">New run</span>
      </Link>
      <button
        type="button"
        onClick={onJump}
        aria-label="Jump to"
        className="nav-jump flex h-9 items-center gap-2.5 rounded-control border border-line bg-bg px-2.5 text-left text-sm text-ink3 transition-colors duration-150 hover:border-line2 hover:text-ink2"
      >
        <Search className="size-4 shrink-0" aria-hidden />
        <span className="nav-label flex-1">Jump to…</span>
        <span className="nav-label flex items-center gap-0.5 pointer-coarse:hidden" aria-hidden>
          <Kbd>Ctrl</Kbd>
          <Kbd>K</Kbd>
        </span>
      </button>
      <Nav {...(onNavigate ? { onNavigate } : {})} />
      {frame && (
        <button
          type="button"
          aria-label="Open menu"
          onClick={onMenu}
          style={barPlace(5)}
          className="nav-more nav-item relative items-center gap-2.5 rounded-control px-2.5 text-sm text-ink2 transition-colors duration-150 hover:bg-hover hover:text-ink"
        >
          <span className="nav-icon grid shrink-0 place-items-center">
            <MenuIcon className="size-[18px]" aria-hidden />
          </span>
          <span className="nav-label">Menu</span>
        </button>
      )}
      <Footer />
    </div>
  );
}

/** The whole navigation over the page: a sheet from the bottom on a phone, a drawer from the left on a tablet. */
function MenuLayer({ onClose, onJump }: { onClose: () => void; onJump: () => void }) {
  const panel = useModal<HTMLDivElement>(true, onClose);
  return (
    <div className="fixed inset-0 z-50 lg:hidden">
      <div className="absolute inset-0 animate-fade bg-scrim" aria-hidden onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
        tabIndex={-1}
        className="absolute inset-x-0 bottom-0 flex max-h-[88dvh] animate-sheet flex-col overflow-hidden rounded-t-2xl border-t border-line2 bg-panel pb-[var(--safe-b)] outline-none md:inset-y-0 md:right-auto md:max-h-none md:w-[304px] md:animate-drawer md:rounded-none md:border-t-0 md:border-r"
      >
        <span
          className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-line2 md:hidden"
          aria-hidden
        />
        <IconButton label="Close menu" onClick={onClose} className="absolute top-3 right-3 z-10">
          <X aria-hidden />
        </IconButton>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          <Sidebar onNavigate={onClose} onJump={onJump} />
        </div>
      </div>
    </div>
  );
}

export function Shell() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  // The menu belongs to the page it was opened on: going anywhere else closes it, with no effect to run.
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const menu = menuFor === path;
  const [jump, setJump] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setJump((v) => !v);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const openJump = () => {
    setMenuFor(null);
    setJump(true);
  };

  return (
    <div className="flex h-dvh flex-col bg-bg text-ink md:flex-row">
      <a
        href="#main"
        className="sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:top-3 focus-visible:left-3 focus-visible:z-[70] focus-visible:rounded-control focus-visible:bg-raised focus-visible:px-3 focus-visible:py-2"
      >
        Skip to the page
      </a>
      <aside className="nav-frame relative z-30 shrink-0 border-line bg-panel" aria-label="Sidebar">
        <Sidebar frame onMenu={() => setMenuFor(path)} onJump={openJump} />
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {import.meta.env.VITE_KRAMA_DEMO === '1' && (
          <div
            role="status"
            className="border-b border-line bg-panel px-4 py-2 text-[13px] text-ink2"
          >
            Demo workspace with sample data. Starting a run here does not launch real agents
          </div>
        )}
        <ConnectionNotice />
        <main
          id="main"
          tabIndex={-1}
          className="scroll-thin min-h-0 flex-1 overflow-y-auto outline-none"
        >
          {/* Keyed by the screen, so each one arrives with the same short rise. */}
          <div key={path} className="h-full animate-page">
            <Outlet />
          </div>
        </main>
      </div>

      {menu && <MenuLayer onClose={() => setMenuFor(null)} onJump={openJump} />}
      {jump && <CommandPalette onClose={() => setJump(false)} />}
    </div>
  );
}
