// The two polite live regions (US-08.6, US-21.3). The typed line is aria-hidden, so the full
// line is written once here, when its id changes. Status text and errors go to the second region.
// Only strings reach textContent.

import type { ViewModel } from '../model/view-model';

export interface AnnounceRegion {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export interface AnnounceEnv {
  readonly line: AnnounceRegion;
  readonly status: AnnounceRegion;
}

export interface Announcer {
  update(vm: ViewModel): void;
}

export function createAnnouncer(env: AnnounceEnv): Announcer {
  let lastLineId: number | null = null;
  let lastStatus = '';
  let alertOn = false;

  return {
    update(vm: ViewModel): void {
      // The id is kept across null announces, so a line is never read twice.
      if (vm.announce !== null && vm.announce.lineId !== lastLineId) {
        lastLineId = vm.announce.lineId;
        env.line.textContent = vm.announce.text;
      }

      // Exactly the `unavailable` and `line_dropped` end screens offer a plain Call button.
      const isError = vm.controls.kind === 'end' && vm.controls.call && vm.screen.kind === 'end';
      const text = isError && vm.screen.kind === 'end' ? vm.screen.text : (vm.status ?? '');

      if (isError !== alertOn) {
        alertOn = isError;
        if (isError) env.status.setAttribute('role', 'alert');
        else env.status.removeAttribute('role');
      }
      if (text !== lastStatus) {
        lastStatus = text;
        env.status.textContent = text;
      }
    },
  };
}
