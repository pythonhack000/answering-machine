#!/usr/bin/env node
// Pre-commit and `npm run check` guard: fails on secret-looking strings.
// Prints file:line and the rule name only, never the matched value, so the
// output is safe to paste into logs and issues.
//
// Allow marker: a line that ends with the comment `check-secrets: test fixture`
// is skipped. Use it only for invented values in tests, never for real secrets.
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";

// Values that are references or type annotations, not literals.
const NON_LITERAL = /^(?:process|env|import|undefined|null|true|false|string|number|unknown|any)\b/;

const RULES = [
  { name: "elevenlabs-key", re: /\bsk_\w{30,}/ },
  { name: "cloudflare-bearer-token", re: /Bearer\s+[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])/ },
  { name: "xi-api-key-literal", re: /xi-api-key["']?\s*[:=]\s*["'](?!\$\{)[^"'\s$]{8,}["']/i },
  { name: "aws-access-key", re: /AKIA[0-9A-Z]{16}/ },
  { name: "private-key-block", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  {
    name: "secret-assignment",
    re: /\b(?:OWNER_PIN|ELEVENLABS_API_KEY)\b["']?\s*[:=]\s*("[^"$\s][^"]*"|'[^'$\s][^']*'|[A-Za-z0-9_+/.-]+)/,
    ok: (m) => {
      const v = m[1].replace(/^["']|["']$/g, "");
      return !NON_LITERAL.test(v);
    },
  },
];

// The marker must end the line (trailing whitespace allowed).
const ALLOW_MARKER = /check-secrets: test fixture\s*$/;

const SKIP_SEGMENT = /(^|\/)(node_modules|dist)(\/|$)|(^|\/)\.dev\.vars$/;

function trackedDefaults() {
  const out = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return out
    .split("\0")
    .filter(Boolean)
    .filter(
      (p) =>
        /^(src|test|tools)\//.test(p) || (!p.includes("/") && p.endsWith(".html")),
    );
}

function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

const args = process.argv.slice(2);
const files = (args.length > 0 ? args : trackedDefaults()).filter((p) => !SKIP_SEGMENT.test(p.replaceAll("\\", "/")));

let found = 0;
for (const file of files) {
  if (!existsSync(file) || !statSync(file).isFile()) continue;
  const buf = readFileSync(file);
  if (isBinary(buf)) continue;
  const lines = buf.toString("utf8").split(/\r?\n/);
  lines.forEach((line, i) => {
    if (ALLOW_MARKER.test(line)) return;
    for (const rule of RULES) {
      const m = rule.re.exec(line);
      if (m && (!rule.ok || rule.ok(m))) {
        console.log(`${file}:${i + 1} ${rule.name}`);
        found++;
      }
    }
  });
}

if (found > 0) {
  console.error(`check-secrets: ${found} finding(s). Rotate anything real before removing it.`);
  process.exit(1);
}
