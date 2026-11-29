# Answering Machine

The home answering machine, back with a brain. Put a call link where you would put your phone number. Strangers talk to the machine in their browser, and it screens every call for you. Scams get flagged with the reason in plain words. Real callers leave a short brief and a confirmed callback number you can dial in one tap.

> Kiroween 2026 entry, category Costume Contest. Work in progress.

## Native review needed

Every item below was written without a native speaker and is marked `TODO(native review)` in the code. A native speaker of Russian and of Tajik must review each one before release (`voice.md`, design D15). English entries are not listed.

Russian (`ru`) and Tajik (`tg`):

- **Digit words**: `src/core/phone/digit-words.ts`. Russian words for 0 to 9. Tajik words for 0 to 9, including the spelling variants Whisper produces (`ӯ`/`у`, `ҷ`/`ч`, `ҳ`/`х`).
- **Plus words**: `src/core/phone/digit-words.ts`. "плюс" in the Russian and Tajik tables.
- **Filler words**: `src/core/phone/digit-words.ts`. Words skipped inside a spoken number.
- **Repeat words**: `src/core/phone/digit-words.ts`. Russian "дважды", "трижды", "два раза", "три раза". The Tajik repeat table is empty on purpose, so Tajik "double five" returns no number until a native speaker supplies the words.
- **Phrase lists**: `src/core/text/phrases.ts`. For each language: "I am real" (`real`), `distress`, `emergency`, `refusal`, `yes`, `no`, `verdict` and `promise`. Tajik callers often mix Tajik and Russian, so check that mixed speech is covered.
- **Read-back**: `src/core/phone/readback.ts`. The Russian "плюс" and the Russian digit words that Tajik calls also use, because a Russian voice reads them. The Tajik `readback` sentence used in `test/core/readback.test.ts` is a placeholder for the i18n text.
- **Test copies**: `test/core/readback.test.ts`, `test/core/readback.property.test.ts`, `test/core/confirm.test.ts` and `test/core/normalise.test.ts` repeat some of these words. Update them together with the source lists.

## Testing

```
npm test            # vitest run, 300 runs per property test
FC_RUNS=1000 npm test
npm run check       # typecheck, lint:core, then the suite at FC_RUNS=1000
```

`FC_RUNS` sets how many cases each fast-check property runs. The default is 300 and `npm run check` uses 1000. `test/core/reachability.test.ts` ignores it and always runs 500 guided runs with a fixed seed. When a property fails, copy the printed seed and path into the test as a regression case.

Mutation spot checks are done by hand once per release, because a passing property proves nothing if it cannot fail. Break one rule, run the tests, confirm the matching property fails, then restore the change:

1. Remove the question cap check in the state machine. The question cap property (P-M5) must fail.
2. Let the classifier parser clamp `confidence` instead of rejecting it. The confidence property (P-P9) must fail.
3. Skip `filterHauntOutput` for generated Haunt lines. The Haunt filter properties (P-H10, P-H11) must fail.

## Licence

MIT. See [LICENSE](LICENSE).
