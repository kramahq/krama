import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import {
  ChevronsUpDown,
  FolderKanban,
  Laptop,
  LogOut,
  Menu as MenuIcon,
  Moon,
  Plus,
  Search,
  Sun,
  X,
} from 'lucide-react';
import { useEffect, useState, type CSSProperties } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Select } from '@/components/ui/select';
import { chooseOrg, signOut } from '@/api/auth';
import { endSession } from '@/api/session';
import { useLiveStatus } from '@/api/live';
import { useCapabilities, useDecisions, useMe } from '@/api/queries';
import { RadioGroup } from 'radix-ui';
import { GlassLayer } from '@/components/liquid-glass';
import {
  GlassMenu,
  GlassMenuContent,
  GlassMenuRadioGroup,
  GlassMenuRadioItem,
  GlassMenuTrigger,
} from '@/components/liquid-glass/glass-menu';
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverTitle,
  GlassPopoverTrigger,
} from '@/components/liquid-glass/glass-popover';
import { SidePanel } from '@/components/ui/overlay';
import { Button, IconButton, Kbd, LinkButton } from '@/components/ui/primitives';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/cn';
import { CommandPalette } from './command';
import { NAV, isCurrent, visibleItems } from './nav';
import { ALL_PROJECTS, useProject } from './project';
import { useTheme, type ThemeChoice } from './theme';

/*
 * The frame around every screen. The navigation is written once and laid out three ways by the width of the window:
 * a bar along the bottom of a phone, a rail of icons on a tablet, a full sidebar on a desktop. It only holds places:
 * what a person does (jump, start a run) and who they are float above the page, in the toolbar. The classes named
 * `nav-*` are what styles.css rearranges; nothing is rendered twice.
 */

function Brand() {
  return (
    <Link
      to="/"
      className="nav-brand flex items-center gap-2.5 rounded-control px-1.5 py-1 no-underline"
    >
      <span
        className="grid size-7 shrink-0 place-items-center rounded-[9px] bg-ink text-bg"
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
  if (!enabled) return null;
  return (
    <div className="nav-project">
      <GlassMenu modal={false}>
        <GlassMenuTrigger
          aria-label="Switch project"
          title="Switch project"
          className="h-10! w-full px-3.5! text-sm! [&>span]:w-full"
        >
          <FolderKanban className="opacity-60" aria-hidden />
          <span className="nav-label min-w-0 flex-1 truncate text-left">
            {project?.name ?? 'All projects'}
          </span>
          <ChevronsUpDown className="nav-label opacity-60" aria-hidden />
        </GlassMenuTrigger>
        <GlassMenuContent align="start" className="min-w-60">
          <GlassMenuRadioGroup value={selected} onValueChange={(v) => select(String(v))}>
            {[
              { id: ALL_PROJECTS, name: 'All projects', description: 'Everything you can see' },
              ...projects,
            ].map((p) => (
              <GlassMenuRadioItem
                key={p.id}
                value={p.id}
                closeOnSelect
                className="h-auto! min-h-10 py-2"
              >
                <span className="min-w-0">
                  <span className="block">{p.name}</span>
                  {'description' in p && p.description && (
                    <span className="block max-w-64 truncate text-[13px] font-normal opacity-60">
                      {p.description}
                    </span>
                  )}
                </span>
              </GlassMenuRadioItem>
            ))}
          </GlassMenuRadioGroup>
        </GlassMenuContent>
      </GlassMenu>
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
    <nav aria-label="Main" className="nav-scroll -mx-2 flex min-h-0 flex-1">
      <div className="nav-list scroll-thin flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
        {NAV.map((g) => {
          const items = visibleItems(g, caps.data, me.data?.roles);
          if (items.length === 0) return null;
          return (
            <div key={g.label} className="nav-group flex flex-col px-2 py-1">
              <div className="nav-group-label px-2.5 pt-2 pb-1 text-xs font-semibold text-ink3">
                {g.label}
              </div>
              <ul className="nav-menu m-0 flex list-none flex-col gap-0.5 p-0">
                {items.map((i) => {
                  const active = isCurrent(i, path);
                  return (
                    <li key={i.to} className="nav-entry">
                      <Link
                        to={i.to}
                        onClick={onNavigate}
                        aria-current={active ? 'page' : undefined}
                        data-bar={i.bar === undefined ? '0' : '1'}
                        style={barPlace(i.bar)}
                        className="nav-item relative flex h-9 items-center gap-2.5 rounded-xl px-2.5 text-sm font-medium text-ink2 no-underline transition-colors duration-150 hover:bg-hover hover:text-ink aria-[current=page]:bg-current/10 aria-[current=page]:font-semibold aria-[current=page]:text-ink pointer-coarse:h-11"
                      >
                        <span className="nav-icon grid shrink-0 place-items-center">
                          <i.icon className="size-[18px]" aria-hidden />
                        </span>
                        <span className="nav-label min-w-0 flex-1 truncate">{i.label}</span>
                        {i.badge === 'inbox' && count > 0 && (
                          <span
                            className="nav-badge measured grid h-5 min-w-5 place-items-center rounded-full bg-accent px-1.5 text-xs font-semibold text-accent-ink"
                            aria-label={`${count} waiting for you`}
                          >
                            {count}
                          </span>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </nav>
  );
}

const CONNECTION = {
  live: { dot: 'bg-ok', label: 'Live' },
  connecting: { dot: 'bg-ink3', label: 'Connecting…' },
  reconnecting: { dot: 'bg-bad', label: 'Reconnecting…' },
  disconnected: { dot: 'bg-bad', label: 'Offline' },
} as const;

/** A quiet capsule in the toolbar that says something and does nothing. */
const FLAG = 'panel flex h-8 min-w-0 items-center gap-2 rounded-full px-3 text-[13px] font-medium';

/**
 * The state of the live connection. A lost one is shown wherever the person is, because what is on screen may be out
 * of date; while all is well it is only said to a screen reader.
 */
function ConnectionPill() {
  const { status, reason } = useLiveStatus();
  const lost = status === 'reconnecting' || status === 'disconnected';
  return (
    <div role="status" title={reason} className={lost ? FLAG : 'sr-only'}>
      <span
        className={cn(
          'size-2 shrink-0 rounded-full bg-bad',
          status === 'reconnecting' && 'skeleton',
        )}
        aria-hidden
      />
      <span>{CONNECTION[status].label}</span>
      {lost && (
        <span className="truncate text-ink2 max-xl:sr-only">What you see may be out of date</span>
      )}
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
      <Select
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
      </Select>
    </label>
  );
}

const initial = (name: string | undefined) => name?.slice(0, 1).toUpperCase() ?? '';

/** Who is signed in, and what is theirs to set: how the app looks, which organisation it acts in, and the way out. */
function AccountPanel() {
  const me = useMe();
  const [theme, setTheme] = useTheme();
  const { status } = useLiveStatus();
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <span
          className="grid size-10 shrink-0 place-items-center rounded-full bg-current/10 text-[15px] font-semibold"
          aria-hidden
        >
          {initial(me.data?.name)}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-semibold">{me.data?.name ?? 'Signing in…'}</span>
          <span className="flex items-center gap-1.5 text-[13px] opacity-75">
            <span className={cn('size-2 rounded-full', CONNECTION[status].dot)} aria-hidden />
            {status === 'live' ? 'Connected' : CONNECTION[status].label}
          </span>
        </span>
        <IconButton label="Sign out" onClick={() => void signOut(endSession)}>
          <LogOut aria-hidden />
        </IconButton>
      </div>
      <OrgSwitcher />
      {/* Plain, because it lies on glass already. */}
      <RadioGroup.Root
        aria-label="Theme"
        value={theme}
        onValueChange={(v) => setTheme(v as ThemeChoice)}
        className="grid grid-cols-3 gap-1 rounded-full bg-current/7 p-1"
      >
        {THEMES.map((t) => (
          <RadioGroup.Item
            key={t.value}
            value={t.value}
            className="flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full text-[13px] font-medium opacity-75 transition-[background-color,opacity] duration-150 hover:opacity-100 data-[state=checked]:bg-white data-[state=checked]:font-semibold data-[state=checked]:text-neutral-900 data-[state=checked]:opacity-100 data-[state=checked]:shadow-sm pointer-coarse:h-10 [&_svg]:size-4"
          >
            <t.icon aria-hidden />
            {t.label}
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    </div>
  );
}

/** What floats above every page: find anything, start work, and the person's own menu. On a phone the bottom bar has them. */
function Toolbar({ onJump }: { onJump: () => void }) {
  const me = useMe();
  return (
    <div className="pointer-events-none z-20 flex items-center gap-3 px-4 pt-3 max-md:justify-center md:absolute md:inset-x-0 md:top-0 md:px-6 lg:px-8 [&>*]:pointer-events-auto">
      <Button
        aria-label="Jump to"
        onClick={onJump}
        className="w-64 justify-start! max-md:hidden lg:w-80"
      >
        <Search className="opacity-60" aria-hidden />
        <span className="flex-1 text-left font-normal opacity-70">Jump to…</span>
        <span className="flex items-center gap-0.5 pointer-coarse:hidden" aria-hidden>
          <Kbd>Ctrl</Kbd>
          <Kbd>K</Kbd>
        </span>
      </Button>
      <span className="flex-1 max-md:hidden" />
      <ConnectionPill />
      {import.meta.env.VITE_KRAMA_DEMO === '1' && (
        <span
          title="Sample data. Starting a run here does not launch real agents"
          className={cn(FLAG, 'shrink-0 text-ink2')}
        >
          Demo, no real agents run
        </span>
      )}
      <LinkButton variant="primary" className="max-md:hidden">
        <Link to="/runs/new">
          <Plus aria-hidden />
          New run
        </Link>
      </LinkButton>
      <div className="max-md:hidden">
        <GlassPopover from="top">
          <GlassPopoverTrigger
            aria-label="Your account"
            title="Your account"
            className="size-10! px-0! text-sm! font-semibold! pointer-coarse:size-11!"
          >
            {initial(me.data?.name)}
          </GlassPopoverTrigger>
          <GlassPopoverContent align="end" sideOffset={26} className="w-80">
            <GlassPopoverTitle className="sr-only">Your account</GlassPopoverTitle>
            <AccountPanel />
          </GlassPopoverContent>
        </GlassPopover>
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
      {frame ? (
        // Only on the phone's bottom bar, in its middle; anywhere wider the toolbar has it.
        <Link to="/runs/new" style={barPlace(3)} className="nav-new no-underline">
          <span className="nav-icon grid shrink-0 place-items-center">
            <Plus className="size-[18px]" aria-hidden />
          </span>
          <span className="nav-label">New run</span>
        </Link>
      ) : (
        <button
          type="button"
          onClick={onJump}
          aria-label="Jump to"
          className="flex h-11 shrink-0 cursor-pointer items-center gap-2.5 rounded-full bg-current/7 px-4 text-left text-sm text-ink2 transition-colors duration-150 hover:bg-current/10"
        >
          <Search className="size-4 shrink-0" aria-hidden />
          Jump to…
        </button>
      )}
      <Nav {...(onNavigate ? { onNavigate } : {})} />
      {frame && (
        <button
          type="button"
          aria-label="Open menu"
          onClick={onMenu}
          style={barPlace(5)}
          className="nav-more nav-item relative items-center gap-2.5 rounded-xl px-2.5 text-sm text-ink2 transition-colors duration-150 hover:bg-hover hover:text-ink"
        >
          <span className="nav-icon grid shrink-0 place-items-center">
            <MenuIcon className="size-[18px]" aria-hidden />
          </span>
          <span className="nav-label">Menu</span>
        </button>
      )}
      {!frame && (
        <div className="border-t border-line px-1 pt-4 pb-1">
          <AccountPanel />
        </div>
      )}
    </div>
  );
}

/** The whole navigation over the page: a sheet from the bottom on a phone, a drawer from the left on a tablet. */
function MenuLayer({ onClose, onJump }: { onClose: () => void; onJump: () => void }) {
  return (
    <SidePanel bare title="Menu" side="left" onClose={onClose} className="sm:max-w-76">
      <IconButton label="Close menu" onClick={onClose} className="absolute top-3 right-3 z-10">
        <X aria-hidden />
      </IconButton>
      <div className="scroll-thin min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
        <Sidebar onNavigate={onClose} onJump={onJump} />
      </div>
    </SidePanel>
  );
}

const BAR = { pointerLight: false };

export function Shell() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  // The menu belongs to the page it was opened on: going anywhere else closes it, with no effect to run.
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const menu = menuFor === path;
  const [jump, setJump] = useState(false);
  const phone = useIsMobile();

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
    <div className="flex h-dvh min-h-0 w-full flex-col text-ink md:flex-row">
      <a
        href="#main"
        className="sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:top-3 focus-visible:left-3 focus-visible:z-[70] focus-visible:rounded-control focus-visible:bg-solid focus-visible:px-3 focus-visible:py-2"
      >
        Skip to the page
      </a>
      <aside
        className="nav-frame relative z-30 shrink-0"
        aria-label="Sidebar"
        {...(phone ? { 'data-glass-host': '' } : {})}
      >
        {/* On a phone the bar is the kit's tab bar: glass, with the page running under it. */}
        {phone && <GlassLayer surface="hybrid" floating swell={false} optics={BAR} />}
        <Sidebar frame onMenu={() => setMenuFor(path)} onJump={openJump} />
      </aside>

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <Toolbar onJump={openJump} />
        <main
          id="main"
          tabIndex={-1}
          className="scroll-thin min-h-0 flex-1 overflow-x-hidden overflow-y-auto outline-none md:pt-16 max-md:pb-[calc(var(--bar-h)+var(--safe-b)+0.75rem)]"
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
