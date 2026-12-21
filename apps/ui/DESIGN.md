# Krama UI design system

This file is the locked design system for `apps/ui`. Every screen follows it, and so does anything built later (the pack Studio included). If a screen needs something this file does not have, add it here and to `src/components/ui/` first, then use it. Do not style one screen on its own.

The tokens and the motion live in [`src/styles.css`](src/styles.css). The parts live in [`src/components/ui/primitives.tsx`](src/components/ui/primitives.tsx) and [`src/components/ui/overlay.tsx`](src/components/ui/overlay.tsx).

## 1. Who it is for

Two people use every screen, and each screen serves both.

- **A person doing work.** They start a run, watch it, and answer its questions. The default view of every screen is for them: plain words, one obvious next step, no settings they do not need.
- **A person running the installation.** They manage machines, credentials, limits and packs, and they need every detail. The detail is one step away, behind a `Disclosure` named "More options", "Details" or "Advanced". It is never removed, and never in the way.

When you add a control, ask which of the two needs it. If only the second, it goes in the second level.

## 2. Look

A quiet console. Flat neutral surfaces, hairline borders, no shadows on the page, no gradients, no glow. Colour appears only where it means something.

| Colour | Token                                                                            | Means                                                                                  |
| ------ | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Amber  | `accent`, `warn`                                                                 | A person. The one main action of a screen, "needs you", a step that waits for someone. |
| Blue   | `info`                                                                           | An agent or the system. Working, running, live.                                        |
| Green  | `ok`                                                                             | It worked.                                                                             |
| Red    | `bad`                                                                            | It failed, or it destroys something.                                                   |
| Greys  | `ink`, `ink2`, `ink3`, `line`, `line2`, `bg`, `panel`, `raised`, `hover`, `sunk` | Everything else.                                                                       |

- `bg` is the page. `raised` is a card or a field on it. `panel` is the navigation and quiet insets. `hover` is one step darker than whatever is under the pointer.
- Text has three roles: `text-ink` (what you read), `text-ink2` (what supports it), `text-ink3` (meta and placeholders). Do not invent a fourth.
- `accent` is a fill with `text-accent-ink` on it. Amber as text or as an icon is `text-warn` (it is dark enough to read on a light page).
- One amber button per screen: the thing that screen asks of the person ("Start run", "Confirm", "Install"). If two things look primary, one of them is `secondary`. "New run" in the navigation is ink, not amber, so it never competes with the screen's own action.
- Never write a colour value in a component. Use the Tailwind names of the tokens (`bg-raised`, `text-ink2`, `border-line`).
- Light and dark are both first class. Check both.

## 3. Type

- **Atkinson Hyperlegible Next** for everything a person reads. Weights 400 and 500; 600 only for the wordmark. It was chosen over Host Grotesk, Inter, Geist and IBM Plex Sans on the real screens: the hyphen in an id or a file path reads as a hyphen, capital I, lowercase l, 1, 0 and O are all different shapes, and it is the narrowest of them at 13 to 14 pixels, so a phone row truncates less.
- **Atkinson Hyperlegible Mono** (class `measured`) only for what the system measured or wrote: an id, a version, a hash, a cost, a count, a time, a command, code. Never for a label, a heading or a button.
- Sizes: page title `text-2xl` (24px), section title `text-base` (16px) medium, body `text-sm` (14px), support `text-[13px]`, small label and meta `text-xs` (12px). Nothing below 12px except the 11px names on the navigation rail.
- Sentence case everywhere. No capitals for labels, no letter spacing on small text, no italics for emphasis. A small label is the class `label`.
- Numbers that sit in a column use `measured` so they line up.

## 4. Space and shape

- Spacing is the Tailwind scale (4px steps). Inside a group `gap-1` to `gap-3`; between groups `gap-6` to `gap-8`. No one-off values like `mt-[13px]`.
- Radii: cards `rounded-card` (12px), controls `rounded-control` (8px), chips and inner items `rounded-md` (6px), pills only for counts and avatars.
- Never put a `Card` inside a `Card`. Divide the inside with `divide-y divide-line` or a `border-t border-line`.
- Control heights: small 32px, default 36px, large 44px. On a touch screen (`pointer-coarse:`) every control is at least 40px, and its tap area at least 44px (class `hit` on a small icon button).

## 5. Layout

Every screen is a `Page`:

```tsx
<Page>
  {' '}
  {/* width="wide" (default), "narrow" for a form, "full" for panes */}
  <PageHeader title="Runs" sub="3 are working" back={<BackLink>…</BackLink>}>
    {/* the page's actions */}
  </PageHeader>
  …
</Page>
```

- `Page` gives the side padding and the width cap. Do not add `px-4 md:px-7` or a `max-w-*` to a screen yourself. The header and the body always share a left edge.
- A list page is `wide`. A form or a page read top to bottom is `narrow`. A screen with its own panes (the Inbox, a run's Live view) is `full` and manages its own height with `h-full min-h-0`.
- A detail page has a `BackLink` to its list in the header. One style of back link, everywhere.
- Three widths are designed, not one: phone (under 768px), tablet (768px to 1023px), desktop (1024px up). The frame gives the page about 390px, 744px and 1190px at the usual sizes. Use `md:` and `lg:` with that in mind: at `md` the page is **not** wide, so a table that needs five columns starts at `lg`, and a two-pane layout below `lg` shows one pane at a time.
- On a phone a row of a table becomes a stacked row (title, then meta, then state). No sideways scrolling of a page; only a tab row or a chip row may scroll sideways.
- The phone has a bar along the bottom. The frame already leaves room for it. A sticky action row on a phone sits at the bottom of the page (`sticky bottom-0`), above that bar.

## 6. The four states

Every region that shows data has four states, and all four are designed:

- **Loading**: `Skeleton` blocks in the shape of what is coming. No spinner for a region; a spinner only inside a busy `Button`.
- **Empty**: `EmptyState` with a title that says what would be here, one sentence, and the one action that fills it. First-use empty states take an `art` drawing (`EmptyFigure`): the object that would hold the thing, holding none (a letter rack for the Inbox, a table with empty stools for runs, an open crate for packs, a desk mat with a laptop's outline for machines, a blank month board for schedules). The drawings are one stroke in four weights from the theme, never a colour; a shape is filled with `--surface`, which `bg-bg`, `bg-raised` and `bg-panel` set, so put a drawing on one of those.
- **Error**: a `Notice tone="bad"` in place of the region, with "Try again". The rest of the page keeps working. Only when the page's main object did not load does the whole page become `LoadError`.
- **Full**: the data.

An error message says what happened and what to do, in that order. Never only "Something went wrong".

## 7. Parts

| Part                                                                           | Use it for                                                                                                                                                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Button` (`primary`, `secondary`, `ghost`, `danger`; `sm`, `md`, `lg`; `busy`) | Every action. `buttonStyle()` for a `Link` that must look like one. Never nest a `Button` inside a `Link`.                                                                                 |
| `IconButton`                                                                   | An action that is only an icon. `label` is required.                                                                                                                                       |
| `Menu`                                                                         | The lesser actions of a row or a page, behind one "more" button. A row shows one action at most.                                                                                           |
| `Badge`                                                                        | A state, in words, with a tone. `dot` for a state that is happening now.                                                                                                                   |
| `RoleChip`                                                                     | The id of a role or an agent.                                                                                                                                                              |
| `Card`                                                                         | A panel.                                                                                                                                                                                   |
| `Segmented`                                                                    | A choice between views of the same thing (All, Active, Done).                                                                                                                              |
| `Tabs`                                                                         | The parts of one object (a run's Overview, Activity, Changes).                                                                                                                             |
| `Chip`                                                                         | A filter that is on or off.                                                                                                                                                                |
| `Field`                                                                        | One field of a form: label, the control, then help or the error. Controls are plain `<input>`, `<select>`, `<textarea>`; they are styled once in `styles.css`, so give them only a width.  |
| `Disclosure`                                                                   | The second level of a screen. Closed by default; its `summary` says what it currently holds.                                                                                               |
| `Dialog`, `ConfirmDialog`                                                      | A question over the page. `ConfirmDialog` is the only way to ask "are you sure".                                                                                                           |
| `Notice`                                                                       | A message that belongs to one part of the page.                                                                                                                                            |
| `EmptyState`, `Skeleton`                                                       | The empty and loading states.                                                                                                                                                              |
| `Section`                                                                      | A titled part of a page, with one action beside the title.                                                                                                                                 |
| `Fact`                                                                         | A labelled value in a `<dl>`.                                                                                                                                                              |
| `Gauge`                                                                        | Use against a limit.                                                                                                                                                                       |
| `Kbd`                                                                          | A key, where a shortcut is named.                                                                                                                                                          |
| `useToast()`                                                                   | What just happened, after an action. `ok` goes away by itself, `error` stays, `undoable` adds "Undo" for an action that can be taken back (section 8).                                     |
| `GrowingTextarea`                                                              | A `<textarea>` as tall as its text (`minRows` at least), styled like the other controls. Measured from `scrollHeight`; its height never animates.                                          |
| `SaveState`                                                                    | One quiet line that says where a person's changes are: saved (with when), saving, not sent yet because offline, or refused (with "Show"). A polite live region.                            |
| `TextDiff`                                                                     | Two texts compared line by line: removed on the bad tone with a minus, added on the ok tone with a plus, long unchanged runs folded. `measured text-xs`; wraps, never scrolls sideways.    |
| `ChoiceList`                                                                   | A choice between a few things that need a sentence each: large tap rows (title, one line of help, a check on the chosen one). Arrow keys move, Space chooses. Not for views (`Segmented`). |

## 8. Behaviour

- **Destructive actions that cannot be taken back** (revoke a machine, remove a credential, stop a run) go through `ConfirmDialog`. The title names the thing ("Remove the credential for Anthropic?"), the body says what stops working, the button repeats the verb ("Remove credential"). Cancel has the focus.
- **Actions that can be taken back** (pause a schedule, disable a pack, delete a schedule, remove a pack) happen on one click, with no question, and `useToast().undoable()` says what was done with an "Undo" for 8 seconds. Either the action is done and Undo does the inverse (pause, resume), or it is held: the thing leaves the lists at once (`hideForUndo`), Undo lets it back, and `commit` sends the real request when the time is up, when the toast is dismissed or when newer toasts push it out. A held action is not sent if the tab is closed inside the time. The wait stops while the pointer or focus is on the toast, Ctrl+Z (Cmd+Z, outside text fields) takes back the latest, and the toast is part of the polite live region. Decide per action: if the server cannot reverse it, it is the first kind of rule above.
- **A disabled button says why.** Put the reason in a line beside it or under it, not only in a tooltip.
- **Validation** shows after a field is left or the form is submitted, never while the person is still typing the first character. The message says what to type.
- **After an action succeeds**, say so with a toast and take the person to the result or the next step. Never leave them on a finished form.
- **State that a link should keep** (a filter, a tab, the chosen row) lives in the address, as it does today.
- **Keyboard**: everything works with Tab, Enter, Space and Escape. Focus is always visible. A layer over the page keeps focus inside it and gives it back when it closes (`useModal`).

## 9. Motion

Motion shows a change of state. It is never decoration.

- Only `transform` and `opacity` move (and colour on hover). Never width, height, top, left or margin. Never `transition-all`.
- Durations: 120ms for feedback (`--dur-micro`), 200ms for a state change (`--dur-short`), 360ms for something that arrives (`--dur-long`). One curve: `ease-out` (`--ease-out`).
- A press sinks one pixel (`active:translate-y-px`, built into `Button`, `IconButton`, `Chip`). Hover is one colour step, with `transition-colors duration-150`. Nothing lifts, scales or glows on hover.
- The chosen item of a `Segmented` or `Tabs` row is marked by an indicator that slides to it.
- Things that arrive rise a little: a page (`animate-page`, done by the frame), a menu (`animate-pop`), a toast (`animate-rise`), a dialog and a sheet (built in). A list that loads may use the class `stagger` once, with `--i` on each row.
- Nothing loops except a `Skeleton` and a busy spinner.
- Everything stops under `prefers-reduced-motion`. That is handled once in `styles.css`; do not add your own.

## 10. Words

- Plain words a new user knows. Say "machine", not "runner"; "needs you", not "awaiting decision". Never show a raw value from the API (`update_available`, `awaiting_decision`, a cron string) without the words for it.
- Sentence case. No exclamation marks. No full stop at the end of a title, a label, a button or a one-line hint.
- A button says what it does ("Start run", "Remove credential"). Never "OK", "Submit" or "Yes".
- Do not join facts with a middle dot or put an arrow in link text. Use a comma, a sentence, or separate elements.
- A number says what it counts and what it is compared with ("$4.20 of $25").

## 11. Checks before a change is done

- `pnpm test` passes, with no test loosened to make it pass. The default test run stays fast.
- `pnpm lint` and `pnpm build` pass.
- The screen was looked at on a phone, a tablet and a desktop, in light and in dark.
- No `font-serif`, no `uppercase`, no `tracking-wide`, no literal colour, no `transition-all`, no animated size in the diff.
