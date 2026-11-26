# Answering Machine

Kiroween 2026 entry, category **Costume Contest** (a haunting UI where the spooky design serves the function). Deadline: Dec 4, 2026, 2:00 PM PT.

## The idea
The home answering machine is back, with a brain. It sounded dumb (a beep and a tape), but it did one job well: you didn't have to pick up for strangers. Today strangers call, text and DM nonstop, and a lot of them are scammers.

Answering Machine gives you a **call link** to put anywhere you would put a phone number: a marketplace listing, a bio, a business card QR. Strangers who open it talk to the machine in their browser. The machine picks up in a calm voice, asks who they are and why they are calling, and keeps them talking for up to 60 seconds. Then it decides what kind of call it was and records it on your tape:

- **Real**: a person with a real reason. You get a short summary and their callback details.
- **Sales**: an ad or a cold pitch. It's logged, and you're not disturbed.
- **Scam**: pressure, urgency, fake bank or police, asks for codes or money. Flagged red, with the reason in plain words ("asked for an SMS code").

Your side is a cassette deck. Each message is a track on the tape: caller name, what kind of call it was, a one-line summary, the full transcript, and playback of the machine's side of the conversation.

## Who it is for
Anyone who has a phone number out in the world, which is everyone. Scammers don't pick an age group, they call everybody: fake bank security, fake delivery, "your account is blocked", "you won a prize". Their script works because you have to answer live and decide on the spot, under pressure. Answering Machine takes that moment away: the machine answers, and you can't rush a machine.

It isn't only a scam filter. Plenty of callers are real people who just want to talk to you: a buyer, an old friend, someone with a question. The machine lets them say what they want, asks the right follow-up questions, and hands you a **brief**: who called, what they want, how to reach them, and whether it's worth calling back. You read thirty seconds of text instead of picking up ten calls.

Typical owners: someone selling a car online, a freelancer with a public number, a small shop, a person who just stopped answering unknown numbers.

## Must have
- **Call page (caller side):** a big "Call" button, mic permission, then a back-and-forth voice conversation. Push to talk on mobile. A visible "you are talking to an automated answering machine" notice before the mic opens.
- **Machine voice:** browser speechSynthesis (no cost). The opening greeting is fixed; follow-up questions are generated.
- **Speech to text:** record with MediaRecorder, transcribe with Whisper on Cloudflare Workers AI (`@cf/openai/whisper-large-v3-turbo`). That works in Chrome, Safari and iOS. Web Speech API recognition is only a fallback (Chrome only).
- **Brain:** an LLM on Cloudflare Workers AI (a Llama 3.x 8B instruct model) through the Worker. One prompt runs the conversation (max 4 questions); one more call at the end classifies it as real / sales / scam and gives a reason and a summary. It returns structured JSON, validated with a schema.
- **Languages:** English, Russian and Tajik. The caller picks a language on the call page, or it is detected from their first answer.
  - Whisper transcribes all three. Tajik accuracy is lower, so the brief marks Tajik transcripts "auto-transcribed, check the wording".
  - The LLM always writes the owner's brief in the owner's language, whatever language the caller spoke.
  - The machine's voice uses browser speechSynthesis. English and Russian voices exist on every major OS. There is usually no Tajik voice, so for Tajik the greeting is a short pre-recorded clip (the owner records it once), and the follow-up questions are shown as large text on the call page while a Russian voice reads them. This fallback is honest and stated in the UI.
- **Callback number:** the conversation ends by asking for a number to call back.
  - The machine reads the number back digit by digit ("plus nine nine two, nine three...") and asks "is that right?". A "no" means one more try.
  - As a fallback, the call page shows a keypad so the caller can type the number. Typed digits always win over transcribed ones.
  - The number is normalised to E.164 by a pure, unit-tested function (spoken digits in English, Russian and Tajik, "double five", local formats with a default country code).
  - If the caller refuses to leave a number, the brief says so. That is a signal too.
- **Call back in one tap:** every REAL track in the brief has a big "Call back" button (a `tel:` link) with the confirmed number, plus "Copy number". Scam tracks never get a call-back button; they show "Do not call back" instead.
- **Check a message:** the owner (or anyone with the deck link) pastes a suspicious SMS or messenger text, or uploads a short voice message. The same classifier returns REAL / SALES / SCAM with the reason, and the result becomes a track on the tape. Most scams arrive as texts, so this covers them with the same backend.
- **Who gets through (owner rules):** the owner decides how the machine treats a caller, from the deck, per caller or for everyone:
  - **Answer** (default): screen the call and write a brief.
  - **Ignore**: the machine never picks up for this caller or device. The call link shows "This line is not taking calls", and nothing reaches the deck.
  - **Haunt** (see below): the machine keeps the caller busy on purpose.
  - Quiet hours: outside the hours the owner sets, the machine takes a message but marks nothing urgent.
- **People you know, but not now:** the owner names a caller from any track ("This is Aziz"). The machine recognises them next time by the confirmed callback number or the device. Then, per person:
  - **Not now**: snooze them for 1 hour, until tonight, or until the owner says otherwise. The machine answers politely ("He can't talk right now, I'll pass it on"), takes the message, and does not ping the owner until the snooze ends. When it ends, the deck shows "Aziz called twice while you were busy".
  - **Never**: the person is ignored for good, as above. The owner can undo it from the deck.
  - **A personal line**: an optional greeting just for that person ("Mom, I'm in class, I'll call after four.").
  - The caller is never told they were snoozed or blocked. They hear the same calm machine as everyone else.
- **Haunt the scammer (the Halloween mode):** when a call is classified SCAM with high confidence (or the owner taps "Haunt this caller"), the machine stops screening and starts wasting the scammer's time.
  - It turns into a slow, confused, slightly spooky old machine: it mishears, asks them to repeat, wanders off ("hold on, the tape is slipping..."), and almost gives a code but loses the thread.
  - It never gives real data. It only stalls.
  - The deck shows a live counter: "You wasted 6 min 12 s of a scammer's time". The track gets its own haunted label.
  - Safety:
    - It only switches after the honest screening questions, and only on a high-confidence SCAM or the owner's tap. A real caller who was misjudged can still say "I am a real buyer", which drops it back to normal screening and flags the track for the owner.
    - Time cap: 10 minutes, to keep the free AI quota.
  - Prior art exists (scam-baiting bots run by phone companies and hobbyists). What we add: it's built into a personal answering machine anyone can share as a link, the owner is in control, and it's a haunting you can watch on the deck.
- **Owner side:** a cassette deck UI, with a list of tracks, filter by type, a red scam flag, mark as read, and delete. It's private behind the owner's link plus a PIN.
- **Backend:** one Cloudflare Worker that calls Workers AI through the `AI` binding, so there is no API key at all. It rate-limits per IP and caps each call at 60 s of audio and 4 turns. The static front end is served by the same Worker (static assets).
- **Storage:** Cloudflare D1 (free tier). Message rows only, with transcripts as text and no audio stored.
- **Halloween touch:** the machine has a cassette personality. Tape hiss, a mechanical click when it picks up, warble on the voice. A scam call gets "chewed tape" (the track label tears) and when a device that was already flagged as a scammer calls again, the machine says "I've heard your voice before" (a hashed device ID, not voice biometrics). It's spooky but tasteful.

## Look: the creepier the tape, the more dangerous the call
The spooky design is the risk signal, not decoration. Every effect tells the owner something about the call.
- **The deck**: a 1980s answering machine seen from above, in warm grey plastic. There is one accent colour, the red record LED. The cassette window shows the tape winding while a message plays.
- **REAL tracks**: a clean, warm label, the tape runs smoothly, and the machine's voice is clear.
- **SALES tracks**: a dull, dusty label and a slow, sagging tape.
- **SCAM tracks** are "possessed":
  - the tape warps and chews, and the label is torn;
  - the red LED bleeds into the frame and flickers in time with the danger score;
  - the machine's voice distorts (wow and flutter, pitch drop) when it reads the scam transcript back.
  - The reason line ("asked for an SMS code") is the one thing left perfectly sharp.
- **Repeat scammer**: the deck shows the earlier tracks from the same device stacked behind the new one, like ghosts.
- **Caller page**: minimal. One big button, with the reels turning while the machine talks.
- All motion respects prefers-reduced-motion. Then the effects become static states: a torn label, a red frame. The meaning stays; only the motion goes.
- No stock photos or brand names on the hardware.

**Design reference: `docs/design/deck.html`.** Open it and pick each track. Kiro builds the real deck from it:
- The brief is a pink "While you were out" message slip.
- Track names are embossed Dymo label tape: black for REAL, grey for SALES, red and torn for SCAM.
- The deck is a beige 1980s machine on a green leather desk pad.
- A scam darkens the room, bleeds the LED, chews the tape, burns the slip edges and stamps "Do not call back". The reason line stays perfectly sharp.

**Caller page reference: `docs/design/call.html`.** The flow is:
1. A notice that an automated machine answers.
2. The machine picks up with tape hiss and the voice typing out on screen.
3. The 1 kHz beep, then hold to talk.
4. A follow-up question, then the number read back digit by digit, or typed on the keypad.
5. "Message recorded".
Sounds are synthesised with Web Audio in `docs/design/tape-sound.js`: the key clunk, the beep, tape hiss, and possessed tape wow for scams. No audio files ship.

**One universe with Page 100 (the other Kiroween entry):** `?from=page100` turns the call page into the "Page 100 station line". The tape label, greeting and copy change, and the caller leaves a message for the teletext station. Page 777 on Page 100 dials this line. A judge who opens both entries finds one world.

## Constraints
- $0 to run: the Workers AI free allocation (10,000 Neurons/day, about 200 minutes of Whisper), the Workers and D1 free tiers, and browser TTS. Before building, check that the chosen models are not on the list restricted for the Free plan, which return 403.
- No secrets exist: the AI binding replaces an API key. The owner PIN is stored hashed.
- Privacy: tell the caller before recording. Store no audio, and transcripts only for the owner. Auto-delete after 30 days.
- Plain TypeScript + Vite (same stack as Page 100), with pure functions for the conversation state machine and the classifier output parsing, tested with Vitest.
- MIT licence and a public repo, with `.kiro` at the root.

## Kiro usage (judged)
- Steering: product, tech, the voice/persona of the machine, and privacy rules.
- Specs: call flow (state machine), proxy, owner deck, and classifier.
- Hooks: run tests on save; check that no secret-looking string is committed (a key pattern check).

## Demo for the video
1. The owner is selling a car and puts the call link in the listing.
2. A buyer calls in Russian, asks about the mileage and leaves a number. The machine reads his number back digit by digit, and he confirms it. On the owner's deck: REAL, a two-line brief in English (the owner's language), and a "Call back" button. The owner taps it and the phone dials the buyer. That closes the loop on screen: the machine filtered out the spam and brought the owner a buyer.
3. "Bank security" calls: "your card is blocked, tell me the code from the SMS". The machine keeps asking questions and the caller loses patience. The track gets a red SCAM flag, chewed tape, and the reason in plain words.
4. The same scammer tries again: "I've heard your voice before." This time the owner taps **Haunt**: the machine drags him through three minutes of slipping tape and mishearing, and the counter on the deck climbs.
5. One shot of the language switch: English / Russian / Tajik.
6. Easter egg: on page 888 of Page 100 (the teletext entry), "call the station" opens this machine. The two entries are linked.

## Build order
Riskiest parts first, all in one push as soon as Kiro credits arrive, never on the last night:
1. Worker + Workers AI check: Whisper and the LLM answer on the Free plan (no 403).
2. Phone number normaliser (pure, tested) and the read-back flow.
3. Conversation state machine and the REAL / SALES / SCAM classifier with schema-validated JSON (pure, tested).
4. Call page: mic, push to talk, TTS, keypad.
5. D1 storage and the owner deck (cassette UI, Call back button).
6. Polish: tape sounds, chewed tape, "I've heard your voice before", languages.
