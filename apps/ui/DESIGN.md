# Krama UI design system

This file is the locked design system for `apps/ui`. Every screen follows it, and so does anything built later (the pack Studio included). If a screen needs something this file does not have, add it here and to `src/components/ui/` first, then use it. Do not style one screen on its own.

It is built on [Liquid Glass UI](https://liquidglass.onemorethink.dev) (MIT), whose source is copied into `src/components/liquid-glass`. Those files are kept exactly as they ship, apart from one `@ts-nocheck` line on top: never edit them, and update them by copying a newer release over them. Screens never import from there; they use the parts in `src/components/ui/`, which is where the look is adjusted.

The tokens and the motion live in [`src/styles.css`](src/styles.css). The parts live in [`src/components/ui/primitives.tsx`](src/components/ui/primitives.tsx) and [`src/components/ui/overlay.tsx`](src/components/ui/overlay.tsx).

## 1. Who it is for

Two people use every screen, and each screen serves both.

- **A person doing work.** They start a run, watch it, and answer its questions. The default view of every screen is for them: plain words, one obvious next step, no settings they do not need.
- **A person running the installation.** They manage machines, credentials, limits and packs, and they need every detail. The detail is one step away, behind a `Disclosure` named "More options", "Details" or "Advanced". It is never removed, and never in the way.

When you add a control, ask which of the two needs it. If only the second, it goes in the second level.

## 2. Look

One wallpaper behind the whole app, with panes of frosted glass on it. Glass only shows where there is something behind it to frost. In light that is warm paper (hue 38) with a corner of sky; on a plain one the white panes look like cards. In dark it is grey light on black, with only a breath of the same warmth: a coloured one turns the whole app its colour. In dark, what lies on top is brighter than what is under it. What a person reads lies on a pane, and the controls that float over the page are the kit's own liquid glass.

| Colour | Token                                  | Means                                                                                                  |
| ------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Blue   | `accent`, `mark`, tone `you`           | Yours to do. The main action of a screen, what is chosen, "needs you", a step that waits for a person. |
| Violet | `info`                                 | An agent or the system. Working, running.                                                              |
| Green  | `ok`                                   | It worked.                                                                                             |
| Red    | `bad`                                  | It failed, it is overdue, or it destroys something.                                                    |
| Yellow | `warn`                                 | A real warning: a budget nearly used up, a risk to read about. Never for "waiting for you".            |
| Ink    | `ink`, `ink2`, `ink3`, `line`, `line2` | Everything else. Icons are ink: an icon is not a state.                                                |

- The action is the opposite of the page: blue at hue 218 on paper at hue 38. That is why it stands out, and why it is never amber: amber is next to the paper and next to the yellow of a warning.
- `accent` is a fill with white text on it (at least 4.5 to 1 as it is drawn, glass included). `mark` is the same blue for an icon or a line on a pane (at least 3 to 1). They differ in dark, so do not use one for the other.
- "Yours to do" and "an agent is working" are read side by side in the Live view. If either colour changes, check that blue and violet are still far apart, also for a person who cannot tell red from green.
- Surfaces are veils, not colours. `.panel` (or `Card`) is a pane. A `.panel` inside a `.panel`, `.well` and `bg-panel` are a part of a pane set off from the rest: glass is never stacked on glass. `bg-solid` hides what is behind it, for a drawing or a document. `.tile` is the square an icon sits on. `.dock` is a row of actions that stays in reach while the page scrolls under it.
- The kit reads the nearest background colour to choose light or dark glass, and does not look at its opacity. So a veil keeps the hue of its theme: nearly clear white on a light page, never nearly clear black.
- Do not put a kit control (`Segmented`, a glass `Button`) inside a popover or a menu, which are glass already. Use a plain control there.
- The kit's glass is `liquid`, set once in `main.tsx`. Its default, `hybrid`, its `frosted` cards, the `frame` of a card and its popup surfaces (`GlassMenu`, `GlassPopover`, `GlassSelect`) all need a second shader that a browser on Windows took 25 seconds to prepare on a first visit, with the page frozen. Do not use them. What opens from a button is `ui/popup.tsx`, frosted by the browser. (Reported upstream as bilalgursen/liquid-glass issue 182.)
- Text has three roles: `text-ink` (what you read), `text-ink2` (what supports it), `text-ink3` (meta and placeholders). Do not invent a fourth.
- One blue button per screen: the thing that screen asks of the person ("Start run", "Confirm", "Install"). If two things look primary, one of them is `secondary`. "New run" in the toolbar is the one exception.
- Never write a colour value in a screen. Use the Tailwind names of the tokens (`bg-raised`, `text-ink2`, `border-line`).
- Light and dark are both first class. Check both. Someone who asked their device for less transparency or more contrast gets solid panes, and a browser without WebGL2 gets plain frosted controls; both are handled once.
- An animation of opacity on a parent stops the panes in it from seeing the wallpaper. That is why a page only moves when it arrives.

## 3. Type

- **Geist** for everything a person reads: 400 and 500 for text, 600 for headings and buttons, 700 for the title of a page.
- **Geist Mono** (class `measured`) only for what the system measured or wrote: an id, a version, a hash, a cost, a count, a time, a command, code. Never for a label, a heading or a button.
- Sizes: page title 32px, section title 20px, body `text-sm` (14px), support `text-[13px]`, small label and meta `text-xs` (12px). Small label, section title and page title (12, 20, 32) step by about the golden ratio; the sizes between them are for reading and do not. Nothing below 12px except the 11px names on the navigation rail.
- Sentence case everywhere. No capitals for labels, no letter spacing on small text (large titles are set a little tighter), no italics for emphasis. A small label is the class `label`.
- Numbers that sit in a column use `measured` so they line up.

## 4. Space and shape

- Spacing is the Tailwind scale (4px steps). Inside a group `gap-1` to `gap-3`; between groups `gap-6` to `gap-8`. No one-off values like `mt-[13px]`.
- Radii: panes `rounded-card` (24px), a part inside a pane 16 to 18px, small insets `rounded-control` (12px). Buttons, fields of one line, chips and badges are capsules.
- Prefer dividing the inside of a `Card` with `divide-y divide-line` or a `border-t border-line`. A `Card` inside a `Card` is allowed for one part that stands apart, and draws itself as a flat inset.
- Control heights: small 32px, default 40px, large 48px. On a touch screen (`pointer-coarse:`) every control is at least 40px, and its tap area at least 44px (class `hit` on a small icon button).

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
- Two columns where the first leads are split 61.8 to 38.2 with `lg:split`. Columns that are equals (two fields, two choices) stay equal, and a list beside what it opens keeps a fixed width.
- A list page is `wide`. A form or a page read top to bottom is `narrow`. A screen with its own panes (the Inbox, a run's Live view) is `full` and manages its own height with `h-full min-h-0`.
- A detail page has a `BackLink` to its list in the header. One style of back link, everywhere.
- The frame is a floating sidebar that only holds places, and a toolbar over the page with what a person does: jump to anything, start a run, their account. On a phone both become a floating bar along the bottom and its menu.
- A form is one pane (`panel`), not fields loose on the wallpaper.
- Three widths are designed, not one: phone (under 768px), tablet (768px to 1023px), desktop (1024px up). The frame gives the page about 390px, 744px and 1190px at the usual sizes. Use `md:` and `lg:` with that in mind: at `md` the page is **not** wide, so a table that needs five columns starts at `lg`, and a two-pane layout below `lg` shows one pane at a time.
- On a phone a row of a table becomes a stacked row (title, then meta, then state). No sideways scrolling of a page; only a tab row or a chip row may scroll sideways.
- The phone has a bar along the bottom. The frame already leaves room for it. A sticky action row on a phone sits at the bottom of the page (`sticky bottom-0`), above that bar.

## 6. The four states

Every region that shows data has four states, and all four are designed:

- **Loading**: `Skeleton` blocks in the shape of what is coming. No spinner for a region; a spinner only inside a busy `Button`.
- **Empty**: `EmptyState` with a title that says what would be here, one sentence, and the one action that fills it. First-use empty states take an `art` drawing (`EmptyFigure`): the object that would hold the thing, holding none (a letter rack for the Inbox, a table with empty stools for runs, an open crate for packs, a desk mat with a laptop's outline for machines, a blank month board for schedules). The drawings are one stroke in four weights from the theme, never a colour; a shape is filled with `--solid`, so the lines behind it stay hidden.
- **Error**: a `Notice tone="bad"` in place of the region, with "Try again". The rest of the page keeps working. Only when the page's main object did not load does the whole page become `LoadError`.
- **Full**: the data.

An error message says what happened and what to do, in that order. Never only "Something went wrong".

## 7. Parts

| Part                                                                           | Use it for                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Button` (`primary`, `secondary`, `ghost`, `danger`; `sm`, `md`, `lg`; `busy`) | Every action. `primary` and `secondary` are glass, `ghost` and `danger` are plain.                                                                                                                                                                                                                                                  |
| `LinkButton`                                                                   | A link that looks like a button. Wraps the link: `<LinkButton variant="primary"><Link to="/runs/new">New run</Link></LinkButton>`.                                                                                                                                                                                                  |
| `IconButton`                                                                   | An action that is only an icon. `label` is required.                                                                                                                                                                                                                                                                                |
| `Menu`                                                                         | The lesser actions of a row or a page, behind one "more" button. A row shows one action at most.                                                                                                                                                                                                                                    |
| `Badge`                                                                        | A state, in words, with a tone. `you` is the only filled one, so it is found first. `dot` for a state that is happening now.                                                                                                                                                                                                        |
| `RoleChip`                                                                     | The id of a role or an agent.                                                                                                                                                                                                                                                                                                       |
| `Card`                                                                         | A pane of glass.                                                                                                                                                                                                                                                                                                                    |
| `Segmented`                                                                    | A choice between two or three views of the same thing (Live or Details), in one track.                                                                                                                                                                                                                                              |
| `Tabs`                                                                         | The parts of one object (a run's Overview, Activity, Changes). One track; separate pills on a phone.                                                                                                                                                                                                                                |
| `Chip`                                                                         | A filter that is on or off.                                                                                                                                                                                                                                                                                                         |
| `Filters`                                                                      | Which part of a list is shown (All, Active, Done): separate pills, one always on.                                                                                                                                                                                                                                                   |
| `ChipRow`                                                                      | The same look for a row of `Chip`s. On a phone every row of pills is swiped sideways, reaches both edges of the screen and keeps the chosen one in sight.                                                                                                                                                                           |
| `Field`                                                                        | One field of a form: label, the control, then help or the error. Controls are `Input` and `Textarea` (`ui/base`) and `Select`; give them only a width. `<Input type="search">` is the glass search field.                                                                                                                           |
| `Disclosure`                                                                   | The second level of a screen. Closed by default; its `summary` says what it currently holds.                                                                                                                                                                                                                                        |
| `Dialog`, `ConfirmDialog`                                                      | A question over the page. `ConfirmDialog` is the only way to ask "are you sure".                                                                                                                                                                                                                                                    |
| `Pane`, `SidePanel`                                                            | A glass pane over the page with its own content (Jump to, a picture), and a panel from the side (from the bottom on a phone).                                                                                                                                                                                                       |
| `Notice`                                                                       | A message that belongs to one part of the page.                                                                                                                                                                                                                                                                                     |
| `EmptyState`, `Skeleton`                                                       | The empty and loading states.                                                                                                                                                                                                                                                                                                       |
| `TeamMap`                                                                      | A team, wherever one is shown: the lead, the agents it calls, and theirs below, as discs and lines. Choosing a disc opens one inset with all there is to read about that agent. `compact` in a side column; `actions` and `onAdd` where the team can be changed. `lib/team-map.ts` makes its model from a pack or a Studio outline. |
| `AgentDisc`, `DiscStack`                                                       | An agent as its initials, and several of them in a row ("+3" after the fourth). The name comes from `agentName` ("security-architect" reads "Security architect").                                                                                                                                                                  |
| `Permissions`                                                                  | What a pack asks to use. The same thing asked by several agents is one row: plain words, "High risk" when it is, the discs of who asks. One tick allows it for all of them (mixed when only some are); opened, the raw setting, the reason and a tick for each agent.                                                               |
| `Clamp`                                                                        | Text cut to a few lines (two unless said), with "Show more" only when something is cut. `fade` for a long document.                                                                                                                                                                                                                 |
| `Section`                                                                      | A titled part of a page, with one action beside the title.                                                                                                                                                                                                                                                                          |
| `Fact`                                                                         | A labelled value in a `<dl>`.                                                                                                                                                                                                                                                                                                       |
| `Gauge`                                                                        | Use against a limit.                                                                                                                                                                                                                                                                                                                |
| `Kbd`                                                                          | A key, where a shortcut is named.                                                                                                                                                                                                                                                                                                   |
| `useToast()`                                                                   | What just happened, after an action. `ok` goes away by itself, `error` stays, `undoable` adds "Undo" for an action that can be taken back (section 8).                                                                                                                                                                              |
| `GrowingTextarea`                                                              | A `<textarea>` as tall as its text (`minRows` at least), styled like the other controls. Measured from `scrollHeight`; its height never animates.                                                                                                                                                                                   |
| `SaveState`                                                                    | One quiet line that says where a person's changes are: saved (with when), saving, not sent yet because offline, or refused (with "Show"). A polite live region.                                                                                                                                                                     |
| `TextDiff`                                                                     | Two texts compared line by line: removed on the bad tone with a minus, added on the ok tone with a plus, long unchanged runs folded. `measured text-xs`; wraps, never scrolls sideways.                                                                                                                                             |
| `ChoiceList`                                                                   | A choice between a few things that need a sentence each: large tap rows (title, one line of help, a check on the chosen one). Arrow keys move, Space chooses. Not for views (`Segmented`).                                                                                                                                          |

## 8. Behaviour

- **Destructive actions that cannot be taken back** (revoke a machine, remove a credential, stop a run) go through `ConfirmDialog`. The title names the thing ("Remove the credential for Anthropic?"), the body says what stops working, the button repeats the verb ("Remove credential"). Cancel has the focus.
- **Actions that can be taken back** (pause a schedule, disable a pack, delete a schedule, remove a pack) happen on one click, with no question, and `useToast().undoable()` says what was done with an "Undo" for 8 seconds. Either the action is done and Undo does the inverse (pause, resume), or it is held: the thing leaves the lists at once (`hideForUndo`), Undo lets it back, and `commit` sends the real request when the time is up, when the toast is dismissed or when newer toasts push it out. A held action is not sent if the tab is closed inside the time. The wait stops while the pointer or focus is on the toast, Ctrl+Z (Cmd+Z, outside text fields) takes back the latest, and the toast is part of the polite live region. Decide per action: if the server cannot reverse it, it is the first kind of rule above.
- **A disabled button says why.** Put the reason in a line beside it or under it, not only in a tooltip.
- **Validation** shows after a field is left or the form is submitted, never while the person is still typing the first character. The message says what to type.
- **After an action succeeds**, say so with a toast and take the person to the result or the next step. Never leave them on a finished form.
- **State that a link should keep** (a filter, a tab, the chosen row) lives in the address, as it does today.
- **Keyboard**: everything works with Tab, Enter, Space and Escape. Focus is always visible. A layer over the page keeps focus inside it and gives it back when it closes (`useLayer`).

## 9. Motion

Motion shows a change of state. It is never decoration.

- Only `transform` and `opacity` move (and colour on hover). Never width, height, top, left or margin. Never `transition-all`. The kit moves its own glass (a popover unfolding, the lens of the tabs); leave that to it.
- Durations: 120ms for feedback (`--dur-micro`), 200ms for a state change (`--dur-short`), 360ms for something that arrives (`--dur-long`). One curve: `ease-out` (`--ease-out`).
- Glass buttons answer the pointer by themselves. A plain one shrinks a little when pressed. Hover is one colour step, with `transition-colors duration-150`; only a card that is a link (`panel-link`) and the widgets of Home lift slightly.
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

## 11. How much text

A person should be able to look at a screen, not read it. Six rules, for every screen:

1. **Draw the structure, do not describe it.** A team is a picture (`TeamMap`), not a list of paragraphs.
2. **Say a shared fact once.** When all agents run on the same thing, one line says so. When four agents ask for the same access, it is one row with four discs.
3. **One thing open at a time.** Long text (a description, when an agent is called, a step, instructions) shows for the chosen item only, or is cut after two lines with "Show more" (`Clamp`).
4. **Nothing is removed.** What an administrator could read before is still there, one step away.
5. **No text that explains the screen** when the screen is clear without it. A subtitle or a hint that repeats the title, the label or the button goes.
6. **Consent is never weakened.** Nothing is ticked for a person, every requested id is what is sent, high risk is on show without opening anything, and a setting is put into words only when its meaning has been checked (`lib/access.ts`).

Warnings, errors and words about cost, security or losing something are not explanations: they stay.

## 12. Checks before a change is done

- `pnpm test` passes, with no test loosened to make it pass. The default test run stays fast.
- `pnpm lint` and `pnpm build` pass.
- The screen was looked at on a phone, a tablet and a desktop, in light and in dark.
- No `font-serif`, no `uppercase`, no `tracking-wide`, no literal colour, no `transition-all`, no animated size in the diff.
