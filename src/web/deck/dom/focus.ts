// Focus helpers for the deck. Focus moves only on an owner action, never on a background
// refresh, so a new track arriving while the owner reads does not pull focus away.

export type SelectionSource = 'owner' | 'automatic';

// The heading needs tabindex="-1" to take programmatic focus without joining the tab order.
function makeFocusable(el: HTMLElement): void {
  if (!el.hasAttribute('tabindex')) {
    el.setAttribute('tabindex', '-1');
  }
}

// Moves focus to the Slip heading only when the owner selected the Track.
// Returns true when focus was moved.
export function focusSlipHeading(heading: HTMLElement, source: SelectionSource): boolean {
  if (source !== 'owner') {
    return false;
  }
  makeFocusable(heading);
  // preventScroll: the Slip is already brought into view by the layout, and a jump would hide the list.
  heading.focus({ preventScroll: true });
  return true;
}

// Focuses an input field, for example the PIN field after a failed attempt.
export function focusInput(input: HTMLInputElement | HTMLTextAreaElement): void {
  input.focus();
}
