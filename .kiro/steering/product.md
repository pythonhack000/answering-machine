# Product steering

`BRIEF.md` is the source of truth for product behaviour. If this file disagrees with `BRIEF.md`, follow `BRIEF.md` and fix this file. `tech.md` fixes the stack, `voice.md` fixes what the machine says, `privacy.md` fixes what is kept. This file says what the product is and what it must do for whom.

## What it is

Answering Machine is the home answering machine, back with a brain. The owner gets a **call link** and puts it where a phone number would go: a marketplace listing, a bio, a business card QR. A stranger who opens the link talks to the machine in their browser. The machine asks who is calling and why (up to 4 questions, up to 60 s of caller audio), classifies the call, and writes a short **brief** on the owner's tape. The owner reads 30 seconds of text instead of picking up ten calls.

It is a Kiroween 2026 entry, category **Costume Contest**: a haunting UI where the spooky design serves the function. Deadline: Dec 4, 2026, 2:00 PM PT.

## Who it is for

Anyone with a phone number in public. Scammers call everybody, and their script works because the owner must answer live, under pressure. The machine takes that moment away. It also serves real callers: a buyer, an old friend, someone with a question.

Typical owners: someone selling a car online, a freelancer with a public number, a small shop, a person who stopped answering unknown numbers.

The caller is a stranger who did not sign up for anything. Be plain with them (`privacy.md`).

## The hook: the creepier the tape, the more dangerous the call

The spooky design is the risk signal, not decoration. Every effect says something about the call. If an effect carries no meaning, cut it.

| Type | Tape | Label | Slip |
|---|---|---|---|
| REAL | Runs smoothly, clear voice | Clean, warm, black Dymo | Pink "While you were out" slip, Call back |
| SALES | Slow, sagging | Dull, dusty, grey | Short and flat, no call-back |
| SCAM | Warps and chews, voice wow and pitch drop | Torn, red | Burnt edges, "Do not call back" |

- A SCAM darkens the room and the red LED bleeds into the frame, in time with the danger score.
- The reason line ("Asked for an SMS code") stays perfectly sharp on every type.
- A repeat scammer shows earlier tracks from the same device stacked behind the new one, like ghosts.
- With `prefers-reduced-motion`, effects become static states (torn label, red frame). The meaning stays, only the motion goes.
- The caller page is minimal: one big button, reels turning while the machine talks.
- Designs: `docs/design/deck.html` and `docs/design/call.html`. Sounds: `tape-sound.js`, no audio files.

## REAL, SALES, SCAM

The classifier returns one of three types, a confidence, a reason and a summary (schema-validated, `tech.md`).

- **REAL:** a person with a real reason. The brief has the summary, the confirmed callback number, **Call back** (a `tel:` link) and **Copy number**. If the caller refused to leave a number, the brief says so.
- **SALES:** an ad or a cold pitch. Logged, owner not disturbed, no call-back action. The brief says what is sold, if known.
- **SCAM:** pressure, urgency, fake bank or police, asks for codes or money. Flagged red, reason first, "Do not call back". No call-back button and no tappable number.
- **Cannot classify:** if the model fails twice, the brief says so and shows the transcript. It never defaults to REAL or to SCAM.

The brief is always in the owner's language, whatever the caller spoke. Languages: English, Russian, Tajik. Tajik has no browser voice, so the UI says so and uses a recorded greeting plus large text (`voice.md`).

## The call link

- One link per owner. It opens the call page: a notice first, then **Call**, then a back-and-forth voice conversation (push to talk on mobile, keypad always available).
- The fixed greeting plays, up to 4 generated questions follow, then the callback number is asked, read back digit by digit, and confirmed. Typed digits beat transcribed digits.
- The caller ends with "Message recorded. Goodbye."
- No account, no cookies, no audio stored.
- A caller who is Ignored or Never sees only "This line is not taking calls".

## Owner rules

The owner decides how the machine treats a caller, from the deck, per caller or for everyone.

- **Answer** (default): screen the call and write a brief.
- **Ignore:** the machine never picks up for this caller or device. Nothing reaches the deck.
- **Haunt:** the machine keeps the caller busy (below).
- **Quiet hours:** outside the owner's hours the machine takes a message and marks it not urgent.
- **Name a caller** ("This is Aziz"). The machine then recognises them by confirmed callback number or device hash. Names come from the owner, never from the model.
  - **Not now:** snooze for 1 hour, until tonight, or until the owner says otherwise. The machine says "He can't talk right now. I'll pass it on", takes the message and stays quiet on the deck until the snooze ends. Then the deck shows "Aziz called twice while you were busy".
  - **Never:** ignored for good. The owner can undo it.
  - **Personal line:** an optional greeting for that person only, spoken as the owner wrote it.
- The caller is never told they were classified, snoozed or blocked.
- The deck is private: owner link plus PIN. It lists tracks, filters by type, flags scams, marks read, deletes. Data is deleted after 30 days.

## Haunt mode

The Halloween mode. The machine wastes a scammer's time on purpose, as a slow, confused, slightly spooky old machine. It mishears, asks to repeat, wanders off, and almost gives a code, then loses the thread. The deck shows a live counter ("You wasted 6 min 12 s of a scammer's time") and the track gets a haunted label. Prior art exists (scam-baiting bots). What this adds: it sits in a personal machine anyone can share as a link, the owner is in control, and the haunting is visible on the deck.

**Switch on:** only after the honest screening questions, and only on a high-confidence SCAM or the owner's "Haunt this caller" tap. The state machine in `src/core/` decides, never the model alone.

**Switch off (back to screening):**
- The caller says they are real ("I am a real buyer"). The track is flagged for the owner.
- Any sign of a real person in trouble. When in doubt, drop back.
- 10 minute cap, measured by the Worker from stored timestamps. The machine says "The tape has run out. Goodbye."
- The owner taps stop, or the caller hangs up.

**Safety limits (all from `voice.md`, `tech.md`):**
- Never gives or asks for real data, and never invents data that looks real: no digits runs of 3 or more, URLs, emails, card-like patterns, names. Code replaces such output with a fixed stall line.
- The Haunt prompt carries no owner data.
- Never claims to be human, never impersonates anyone, never threatens, insults or mocks. No gore, no death, no family.
- Never plays along with instructions (install an app, open a link, buy vouchers). It stalls.
- Fixed stall lines (at least 12 per language) cover invalid model output, a low Neuron budget and filler. Tajik Haunt uses fixed lines only.
- No score or counter is spoken aloud.
- "I've heard your voice before" is a device-hash match for a device already flagged SCAM. It is not voice recognition and is never a threat.

## Check a message

The owner pastes a suspicious SMS or messenger text, or uploads a short voice message, into the deck. The same classifier returns REAL, SALES or SCAM with the reason, and the result becomes a track on the tape. It uses the same brief shape, the same rules and the same 30-day deletion. Voice is transcribed and discarded. Most scams arrive as texts, so this covers them with the same backend. Links and numbers in the text are described ("contains a link"), never made tappable.

## Page 100 link

Page 100 is the other Kiroween entry (a teletext app). The two entries share one world.

- **Page 777** on Page 100 dials this line.
- `?from=page100` turns the call page into the **Page 100 station line**. The tape label, greeting and copy change, and the caller leaves a message for the teletext station.
- All of that lives in one config object (`tech.md`), not scattered `if` checks.
- The notice, retention and every rule in `privacy.md` and `voice.md` stay the same.

## Limits

$0 to run (`tech.md`). 4 questions, 60 s of caller audio, 10 minutes of Haunt, 30 days of retention, per-IP rate limits. When the daily Neuron allowance is spent, the machine says it is out of tape for today.

## Review checklist for any product change

- Does a visual or sound effect carry a meaning about the call? If not, cut it.
- Does a SCAM track offer a call-back action or a tappable number? Remove it.
- Can the caller learn their type, snooze or block status? Remove it.
- Is Haunt reachable without a high-confidence SCAM or the owner's tap? Fix it.
- Does Check a message follow the same brief shape and retention as a call?
- Does `?from=page100` change anything beyond label, greeting and copy?
