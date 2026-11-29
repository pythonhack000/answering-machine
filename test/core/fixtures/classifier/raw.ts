// Invented raw classifier answers, as the model might return them (US-13).
// Strings only: no model is called. Every number uses the reserved +992 90 000 0000
// style (privacy.md section 7). Unless a name says otherwise, the fixture is written
// for an English owner (`ownerLang: 'en'`).

// A clean, valid REAL answer with a callback number.
export const CLEAN = `{
  "kind": "REAL",
  "confidence": 0.91,
  "reason": "Asked about the mileage and offered to see the car on Saturday.",
  "summary": "Saw the listing. Asked whether the price is final. Can come on Saturday morning.",
  "caller_name": "Aziz",
  "callback_number": "+992900000000",
  "number_refused": false,
  "ticks": ["please_call", "wants_to_meet"],
  "claims_real": false,
  "caller_lang": "ru"
}`;

// The same answer inside a markdown code fence.
export const FENCED = `\`\`\`json
${CLEAN}
\`\`\``;

// Stray prose before and after the object. The prose has no braces.
export const PROSE_AROUND = `Here is my answer for this call:

${CLEAN}

Let me know if you need anything else.`;

// Valid shape, but summary and reason are Russian. Must fail looksLikeLang for an
// English owner (bad_shape, field summary).
export const RUSSIAN_SUMMARY_FOR_ENGLISH_OWNER = `{
  "kind": "SALES",
  "confidence": 0.8,
  "reason": "Предложил услуги по продвижению сайта.",
  "summary": "Позвонил из компании и предложил продвижение сайта. Номер не оставил.",
  "caller_name": null,
  "callback_number": null,
  "number_refused": true,
  "ticks": [],
  "claims_real": false,
  "caller_lang": "ru"
}`;

// Cut off in the middle of a string, as when the model hits its token limit.
export const TRUNCATED = `{
  "kind": "SCAM",
  "confidence": 0.95,
  "reason": "Asked for an SMS code and said they were your ba`;

export const EMPTY = '';

// SCAM that carries a callback number. The parser must drop the number.
export const SCAM_WITH_NUMBER = `{
  "kind": "SCAM",
  "confidence": 0.97,
  "reason": "Asked for an SMS code and claimed to be your bank.",
  "summary": "Said the card was blocked. Asked for the code from an SMS.",
  "caller_name": null,
  "callback_number": "+992900000001",
  "number_refused": false,
  "ticks": ["urgent"],
  "claims_real": false,
  "caller_lang": "en"
}`;

// Kind in lower case. The parser upper-cases it after trimming, so this is accepted.
export const LOWERCASE_KIND = `{
  "kind": "scam",
  "confidence": 0.9,
  "reason": "Asked for a card number and said it was urgent.",
  "summary": "Claimed to be a bank. Asked for card details.",
  "callback_number": null,
  "ticks": ["urgent"]
}`;

// Two top-level objects. The first one wins; the second says REAL.
export const TWO_OBJECTS = `{
  "kind": "SALES",
  "confidence": 0.7,
  "reason": "Offered a discount on a service plan.",
  "summary": "Sells a service plan. Left no number."
}
{
  "kind": "REAL",
  "confidence": 0.99,
  "reason": "Second object that must be ignored.",
  "summary": "Second object."
}`;

// Confidence as a string. Must be rejected, never converted.
export const CONFIDENCE_AS_STRING = `{
  "kind": "REAL",
  "confidence": "0.9",
  "reason": "Asked about the listing.",
  "summary": "Asked about the listing."
}`;

// Braces, escaped quotes and a backslash inside string values. Valid, and the braces
// must not break the balance scan.
export const BRACES_IN_STRINGS = `Result: {
  "kind": "SALES",
  "confidence": 0.66,
  "reason": "Read a script that said {offer} and \\"free\\" in quotes.",
  "summary": "Pitched a plan with a {discount} code. Said a path like a\\\\b twice.",
  "caller_name": null,
  "callback_number": null,
  "number_refused": false,
  "ticks": [],
  "claims_real": false,
  "caller_lang": "en"
} (end)`;
