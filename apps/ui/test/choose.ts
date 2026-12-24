import { screen } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** Picks from the app's Select as a person does: opens it, then clicks the option, named by its value or its words. */
export async function choose(user: Pick<UserEvent, 'click'>, select: Element, option: string) {
  await user.click(select);
  const options = await screen.findAllByRole('option');
  const hit = options.find((o) => o.dataset.value === option || o.textContent === option);
  if (!hit)
    throw new Error(`No option "${option}": ${options.map((o) => o.textContent).join(', ')}`);
  await user.click(hit);
}

/** What a Select, a radio or a checkbox holds. */
export const chosen = (el: Element) => (el as HTMLElement).dataset.value;
export const isOn = (el: Element) => el.getAttribute('aria-checked') === 'true';

/** The words of every option, in order. Leaves the Select closed again. */
export async function optionsOf(
  user: Pick<UserEvent, 'click'> & { keyboard: (keys: string) => Promise<unknown> },
  select: Element,
) {
  await user.click(select);
  const words = (await screen.findAllByRole('option')).map((o) => o.textContent);
  await user.keyboard('{Escape}');
  return words;
}
