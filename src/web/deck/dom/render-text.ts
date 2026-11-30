// The one helper that writes caller-derived text into the deck DOM.
// It uses `textContent` only, so markup in a caller's words stays text and never becomes an
// element. Assigning `textContent` also removes any existing children of `el`.

export function setText(el: HTMLElement, value: string): void {
  el.textContent = value;
}
