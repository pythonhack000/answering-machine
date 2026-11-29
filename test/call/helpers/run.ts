// Trace runner for the model tests (P41, design 13.1).
// The reducer is a parameter, so this helper does not import `reduce.ts` and can be used
// before that file exists. `checkTrace` (invariants.ts) and the property tests read the result.

import type { Cmd, Input, Model } from '../../../src/call/model/types';

/** The shape of `reduce(model, input)`. */
export type ReduceFn = (model: Model, input: Input) => { readonly model: Model; readonly cmds: readonly Cmd[] };

/** One step of a run: the model before, the input, the model after and the commands emitted. */
export interface TraceStep {
  readonly model: Model;
  readonly input: Input;
  readonly model2: Model;
  readonly cmds: readonly Cmd[];
}

export type Trace = readonly TraceStep[];

/**
 * Feeds `inputs` to `reduceFn` one by one, starting from `initial`.
 * Each step starts from the model the previous step returned.
 */
export function runInputs(reduceFn: ReduceFn, initial: Model, inputs: readonly Input[]): Trace {
  const steps: TraceStep[] = [];
  let model = initial;
  for (const input of inputs) {
    const out = reduceFn(model, input);
    steps.push({ model, input, model2: out.model, cmds: out.cmds });
    model = out.model;
  }
  return steps;
}
