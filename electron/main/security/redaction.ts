// Portions adapted from n8n-io/nod (Copyright 2026 n8n GmbH, Apache-2.0).
// Modified for Vizzard Browser (SQLite / Electron WebContentsView runtime). See NOTICE.
// Multi-layer secret, token, URL, card-run, and structured object redaction engine.

export interface RedactionSpan {
  start: number;
  end: number;
  replacement: string;
}

export interface SecretTextSpanOptions {
  /** Redact Luhn-validated 13-19 digit card numbers (default: true). */
  includeCards?: boolean;
  /** Redact key=value / key:value assignments for secret field names (default: true). */
  includeAssignments?: boolean;
  /** Redact sensitive query/hash parameters in URLs (default: true). */
  includeQueryParams?: boolean;
}

const MAX_SPANS = 4096;
const MAX_MATCHES = 8192;
const PAYLOAD_DEFAULT_BYTES = 16_384;
const HIDDEN = "[redacted]";

const SECRET_NAMES =
  "password|passwd|pwd|passphrase|pin|passcode|securitycode|secret|clientsecret|authorization|proxyauthorization|cookie|setcookie|apikey|xapikey|xauthtoken|xcsrftoken|csrftoken|sessiontoken|accesskey|privatekey|signingkey|masterkey|vaultkey|token|accesstoken|refreshtoken|idtoken|bottoken|credential|credentials|otp|otpcode|verificationcode|totp|totpsecret|cvv|cvc|pan|cardnumber";

const SECRET_KEY_RE = new RegExp(`^(?:${SECRET_NAMES})$`, "i");
const SECRET_SUFFIX_RE = new RegExp(
  `(?:${SECRET_NAMES.split("|")
    .map((name) => `${name.length < 5 ? "(?:^|_)" : ""}${name.split("").join("_*")}`)
    .join("|")})$`,
  "i",
);

const FIELD_CHARS = String.raw`[\p{L}\p{N}_.$-]`;
const FIELD_IDENTIFIER_RE = new RegExp(`^${FIELD_CHARS}+$`, "u");
const ASSIGNMENT_PREFIX_RE = new RegExp(
  String.raw`((["']?)(?<!${FIELD_CHARS})(${FIELD_CHARS}+)\2\s*[:=]\s*)`,
  "gu",
);
const ASSIGNMENT_VALUE_RE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;}&]+/y;

const PRIVATE_KEY_START = "-----BEGIN [^-]*PRIVATE KEY-----";
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9+/_.=:~-]+/gi;
const BASIC_TOKEN_RE = /\bBasic\s+([A-Za-z0-9+/_.=:-]+)/gi;
const PRIVATE_HEADER_RE =
  /\b(?:authorization|proxy-authorization|cookie2?|set-cookie|x-api-key|x-goog-api-key|x-auth-token|x-access-token|x-session-token|x-csrf-token|x-xsrf-token|private-token|ocp-apim-subscription-key|x-amz-security-token)\s*:\s*[^\r\n]+/gi;
const PRIVATE_JSON_SECRET_RE =
  /("(?:authorization|proxy-authorization|cookie2?|set-cookie|x-api-key|x-goog-api-key|x-auth-token|x-access-token|x-session-token|x-csrf-token|x-xsrf-token|private-token|ocp-apim-subscription-key|x-amz-security-token|password|passwd|passphrase|client_?secret|access_?token|refresh_?token|id_?token|oauth_?token|api_?key|apikey|secret|session_?id|sessionid|token|totp_?secret|private_?key|otp|pin|passcode|security_?code|totp|cvv|cvc)"\s*:\s*)(?:"(?:\\.|[^"\\])*"|\d{3,10})/gi;
const PRIVATE_XML_SECRET_RE =
  /(<(?:[a-z0-9_-]+:)?(?:password|passwd|passphrase|pin|passcode|security_?code|client_?secret|access_?token|refresh_?token|id_?token|api_?key|apikey|secret|private_?key|totp|otp|cvv|cvc)\b[^>]*>)((?:<!\[CDATA\[[\s\S]*?\]\]>|[^<]+))(<\/(?:[a-z0-9_-]+:)?(?:password|passwd|passphrase|pin|passcode|security_?code|client_?secret|access_?token|refresh_?token|id_?token|api_?key|apikey|secret|private_?key|totp|otp|cvv|cvc)\s*>)/gi;
const PRIVATE_MULTIPART_SECRET_RE =
  /(Content-Disposition:\s*form-data;\s*name=["'](?:password|passwd|passphrase|pin|passcode|security_?code|client_?secret|access_?token|refresh_?token|id_?token|api_?key|apikey|secret|token|otp|totp|cvv|cvc)["'][^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n)([^\r\n]+)/gi;
const PRIVATE_ROUTE_RE =
  /((?:https?:\/\/[^\s/"'<>]+)?\/(?:vault|credentials)\/)[^\s"'<>]+/gi;
const PRIVATE_QUERY_RE =
  /([?&#;/!](?:access[-_]?token|refresh[-_]?token|id[-_]?token|oauth[-_]?token|user[-_]?token|auth[-_]?token|csrf[-_]?token|jwt[-_]?token|reset[-_]?token|token|code|state|key|api[-_]?key|apikey|client[-_]?secret|secret|password|passwd|passphrase|private[-_]?key|otp|totp|cvv|cvc|pin|passcode|security[-_]?code|session|session[-_]?id|sessionid|sess|signature|sig|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|nonce|jwt|bearer|auth)(?:=|%3d|%253d))[^\s&#"'<>]*/gi;
const PRIVATE_USER_INFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi;
const BASE64_DATA_RE = /\bdata:[^,\s]+;base64,[A-Za-z0-9+/=]+/g;
const CARD_CANDIDATE_RE = /(?<![\p{N}\p{L}.-])\d(?:[ -]?\d){12,18}(?![\p{N}\p{L}-])/gu;

const TOKEN_SHAPES = String.raw`\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|shpat_[A-Fa-f0-9]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|ntn_[A-Za-z0-9]{20,}|secret_[A-Za-z0-9]{20,}|dop_v1_[a-f0-9]{40,}|lin_api_[A-Za-z0-9]{24,}|xox[baprs]-[A-Za-z0-9-]{12,}|xapp-[A-Za-z0-9-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b|${PRIVATE_KEY_START}`;

export function addRedactionSpan(
  spans: RedactionSpan[],
  start: number,
  end: number,
  replacement: string,
): void {
  if (end <= start) return;
  if (spans.length >= MAX_SPANS) throw new Error("Redaction match limit exceeded.");
  spans.push({ start, end, replacement });
}

export function redactionMatches(
  input: string,
  pattern: RegExp,
  visit: (match: RegExpExecArray) => void,
  overlapping = false,
): void {
  const expression = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "") + "g");
  let count = 0;
  for (let match = expression.exec(input); match; match = expression.exec(input)) {
    if (++count > MAX_MATCHES) throw new Error("Redaction match limit exceeded.");
    visit(match);
    if (overlapping || !match[0].length) {
      expression.lastIndex =
        match.index +
        (expression.unicode && (input.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1);
    }
  }
}

export function renderRedactionSpans(input: string, spans: RedactionSpan[]): string {
  if (spans.length === 0) return input;
  const merged: RedactionSpan[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const previous = merged[merged.length - 1];
    if (!previous || span.start >= previous.end) {
      merged.push({ ...span });
    } else {
      previous.end = Math.max(previous.end, span.end);
      if (previous.replacement !== span.replacement) previous.replacement = HIDDEN;
    }
  }
  let result = "";
  let offset = 0;
  for (const span of merged) {
    result += input.slice(offset, span.start) + span.replacement;
    offset = span.end;
  }
  return result + input.slice(offset);
}

function luhnCheck(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

function isKnownCardIssuer(digits: string): boolean {
  const two = Number(digits.slice(0, 2));
  const three = Number(digits.slice(0, 3));
  const four = Number(digits.slice(0, 4));
  return (
    digits[0] === "4" ||
    (two >= 51 && two <= 55) ||
    (four >= 2221 && four <= 2720) ||
    two === 34 ||
    two === 37 ||
    (three >= 300 && three <= 305) ||
    two === 36 ||
    two === 38 ||
    four === 6011 ||
    two === 65 ||
    (three >= 644 && three <= 649) ||
    (four >= 3528 && four <= 3589) ||
    two === 62 ||
    two === 50 ||
    (two >= 56 && two <= 69)
  );
}

function isLuhnCard(candidate: string): boolean {
  const digits = candidate.replace(/\D/g, "");
  return digits.length >= 13 && digits.length <= 19 && isKnownCardIssuer(digits) && luhnCheck(digits);
}

function cardPrefixEnd(match: string): number {
  for (let end = match.length; end > 0; end -= 1) {
    if ((end === match.length || /[ -]/.test(match[end])) && isLuhnCard(match.slice(0, end))) {
      return end;
    }
  }
  return 0;
}

export function secretField(key: string): boolean {
  if (SECRET_KEY_RE.test(key.replace(/[^a-z0-9]/gi, ""))) return true;
  return (
    FIELD_IDENTIFIER_RE.test(key) &&
    SECRET_SUFFIX_RE.test(
      key
        .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1_$2")
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1_$2")
        .replace(/[^a-z0-9]/gi, "_"),
    )
  );
}

function secretAssignmentSpans(input: string): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  const prefix = new RegExp(ASSIGNMENT_PREFIX_RE);
  const value = new RegExp(ASSIGNMENT_VALUE_RE);
  for (let match = prefix.exec(input); match; match = prefix.exec(input)) {
    if (!secretField(match[3])) continue;
    value.lastIndex = prefix.lastIndex;
    const found = value.exec(input);
    if (!found) continue;
    // Skip already-redacted sentinel values so repeated passes stay idempotent.
    if (found[0] !== HIDDEN) {
      addRedactionSpan(spans, found.index, value.lastIndex, HIDDEN);
    }
    prefix.lastIndex = value.lastIndex;
  }
  return spans;
}

function isValidBasicToken(token: string): boolean {
  try {
    const decoded = Buffer.from(token, "base64");
    const encoded = decoded.toString("base64");
    return decoded.includes(58) && (token === encoded || token === encoded.replace(/=+$/u, ""));
  } catch {
    return false;
  }
}

export function secretTextSpans(
  input: string,
  options: SecretTextSpanOptions = {},
): RedactionSpan[] {
  const includeCards = options.includeCards ?? true;
  const includeAssignments = options.includeAssignments ?? true;
  const includeQueryParams = options.includeQueryParams ?? true;
  const spans: RedactionSpan[] = [];

  const whole = (pattern: RegExp, replacement = HIDDEN) =>
    redactionMatches(
      input,
      pattern,
      (match) => addRedactionSpan(spans, match.index, match.index + match[0].length, replacement),
      true,
    );

  const suffix = (pattern: RegExp, trailing = 0) =>
    redactionMatches(
      input,
      pattern,
      (match) =>
        addRedactionSpan(
          spans,
          match.index + match[1].length,
          match.index + match[0].length - trailing,
          HIDDEN,
        ),
      true,
    );

  let keyEnd = 0;
  redactionMatches(input, new RegExp(PRIVATE_KEY_START, "g"), (match) => {
    if (match.index < keyEnd) return;
    const bodyStart = match.index + match[0].length;
    const endMarker = match[0].replace("-----BEGIN ", "-----END ");
    const end = input.indexOf(endMarker, bodyStart);
    const nested = input.indexOf("-----BEGIN ", bodyStart);
    keyEnd = end >= 0 && (nested < 0 || nested > end) ? end + endMarker.length : input.length;
    addRedactionSpan(spans, match.index, keyEnd, HIDDEN);
  });

  whole(BEARER_TOKEN_RE);
  redactionMatches(
    input,
    BASIC_TOKEN_RE,
    (match) => {
      if (isValidBasicToken(match[1])) {
        addRedactionSpan(spans, match.index, match.index + match[0].length, HIDDEN);
      }
    },
    true,
  );
  whole(PRIVATE_HEADER_RE);
  redactionMatches(input, PRIVATE_JSON_SECRET_RE, (match) => {
    const prefix = match[1] ?? "";
    if (!prefix) return;
    addRedactionSpan(spans, match.index + prefix.length, match.index + match[0].length, `"${HIDDEN}"`);
  });
  redactionMatches(input, PRIVATE_XML_SECRET_RE, (match) => {
    const open = match[1] ?? "";
    const val = match[2] ?? "";
    if (!open || !val) return;
    addRedactionSpan(spans, match.index + open.length, match.index + open.length + val.length, HIDDEN);
  });
  redactionMatches(input, PRIVATE_MULTIPART_SECRET_RE, (match) => {
    const prefix = match[1] ?? "";
    const val = match[2] ?? "";
    if (!prefix || !val) return;
    addRedactionSpan(spans, match.index + prefix.length, match.index + prefix.length + val.length, HIDDEN);
  });
  whole(new RegExp(TOKEN_SHAPES, "g"));
  suffix(PRIVATE_ROUTE_RE);
  if (includeQueryParams) suffix(PRIVATE_QUERY_RE);
  suffix(PRIVATE_USER_INFO_RE, 1);

  if (includeCards) {
    redactionMatches(
      input,
      CARD_CANDIDATE_RE,
      (match) => {
        const end = cardPrefixEnd(match[0]);
        if (end > 0) addRedactionSpan(spans, match.index, match.index + end, HIDDEN);
      },
      true,
    );
  }

  if (includeAssignments) {
    for (const span of secretAssignmentSpans(input)) {
      addRedactionSpan(spans, span.start, span.end, span.replacement);
    }
  }

  whole(BASE64_DATA_RE, "[binary omitted]");
  return spans;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function expandSecretVariants(
  secrets: Iterable<string>,
  minimumSecretLength: number,
): { variants: string[]; digitSecrets: string[] } {
  const variants = new Set<string>();
  const digitSecrets = new Set<string>();

  for (const raw of secrets) {
    if (typeof raw !== "string") continue;
    for (const secret of [raw, raw.trim()]) {
      if (!secret || secret.length < minimumSecretLength) continue;
      variants.add(secret);
      variants.add(JSON.stringify(secret).slice(1, -1));
      try {
        variants.add(encodeURIComponent(secret));
        variants.add(encodeURI(secret));
        variants.add(new URLSearchParams({ value: secret }).toString().slice(6));
      } catch {
        // Ignore unencodable strings
      }
      if (/^\d{12,19}$/.test(secret)) {
        digitSecrets.add(secret);
      }
    }
  }

  for (const value of [...variants]) {
    if (/%[0-9A-F]{2}/.test(value)) {
      variants.add(value.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase()));
    }
  }

  return {
    variants: [...variants].filter(Boolean).sort((a, b) => b.length - a.length),
    digitSecrets: [...digitSecrets].sort((a, b) => b.length - a.length),
  };
}

/**
 * Replaces known literal secrets (raw, JSON-escaped, URI/searchParam-encoded incl. lowercase %xx,
 * and spaced/dashed 12-19 digit runs) longest-first using null-sentinel splitting.
 */
export function redactKnownSecrets(
  text: string,
  secrets: Iterable<string>,
  minimumSecretLength = 1,
): string {
  if (!text) return text;
  const { variants, digitSecrets } = expandSecretVariants(secrets, minimumSecretLength);
  let out = text;

  for (const digits of digitSecrets) {
    const spaced = new RegExp(digits.split("").join("\\D{0,3}"), "g");
    out = out.replace(spaced, digits);
  }

  if (variants.length === 0) return out;

  let parts: Array<string | null> = [out];
  for (const variant of variants) {
    parts = parts.flatMap((part) => {
      if (part === null) return [null];
      return part
        .split(variant)
        .flatMap((section, index) => (index > 0 ? [null, section] : [section]));
    });
  }
  return parts.map((part) => part ?? HIDDEN).join("");
}

function compactRedactionSpans(spans: RedactionSpan[]): RedactionSpan[] {
  if (spans.length <= 1) return spans;
  const compacted: RedactionSpan[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const prev = compacted[compacted.length - 1];
    if (!prev || s.start >= prev.end) compacted.push({ ...s });
    else {
      prev.end = Math.max(prev.end, s.end);
      if (prev.replacement !== s.replacement) prev.replacement = HIDDEN;
    }
  }
  return compacted;
}

function knownSecretSpans(
  text: string,
  secrets: Iterable<string>,
  minimumSecretLength: number,
  spans: RedactionSpan[],
): { text: string; spans: RedactionSpan[]; saturated: boolean } {
  const { variants, digitSecrets } = expandSecretVariants(secrets, minimumSecretLength);
  let workSpans = spans;
  let saturated = false;
  const pushSpan = (start: number, end: number) => {
    if (end <= start) return;
    if (workSpans.length >= MAX_SPANS) {
      workSpans = compactRedactionSpans(workSpans);
      if (workSpans.length >= MAX_SPANS) {
        saturated = true;
        return;
      }
    }
    workSpans.push({ start, end, replacement: HIDDEN });
  };
  let out = text;
  for (const digits of digitSecrets) {
    const spaced = new RegExp(digits.split("").join("\\D{0,3}"), "g");
    out = out.replace(spaced, (match, offset: number) => {
      pushSpan(offset, offset + match.length);
      return match;
    });
  }
  if (variants.length === 0) return { text: out, spans: workSpans, saturated };
  const literalRe = new RegExp(variants.map(escapeRegExp).join("|"), "g");
  for (let match = literalRe.exec(out); match; match = literalRe.exec(out)) {
    if (match[0].length > 0) {
      pushSpan(match.index, match.index + match[0].length);
      if (saturated) break;
    } else {
      literalRe.lastIndex += 1;
    }
  }
  return { text: out, spans: workSpans, saturated };
}

/**
 * Redacts built-in secret patterns (PEM keys, Bearer/Basic auth, API token shapes, JWTs,
 * userinfo, sensitive URL params/routes, assignments, Luhn card numbers, data URIs) plus
 * any caller-supplied live secrets and their encoded/spaced variants.
 */
export function redactSecretText(
  value: string,
  secrets: Iterable<string> = [],
  options: SecretTextSpanOptions & { minimumSecretLength?: number } = {},
): string {
  if (!value) return value;
  const minLen = options.minimumSecretLength ?? 4;
  // Collect structural spans FIRST so a 4-char secret colliding with a param name (e.g. "auth")
  // cannot rewrite `?auth=SECRET` before PRIVATE_QUERY_RE masks `SECRET`.
  let baseSpans: RedactionSpan[];
  try {
    baseSpans = secretTextSpans(value, options);
  } catch {
    return HIDDEN;
  }
  const applied = knownSecretSpans(value, secrets, minLen, baseSpans);
  if (applied.saturated) return HIDDEN;
  return renderRedactionSpans(applied.text, applied.spans);
}

function compileSecretTextFn(
  secrets: string[],
  minimumSecretLength = 4,
  spanOptions: SecretTextSpanOptions = {},
): (value: string) => string {
  const { variants, digitSecrets } = expandSecretVariants(secrets, minimumSecretLength);
  const literalPattern = variants.length
    ? new RegExp(variants.map(escapeRegExp).join("|"), "g")
    : null;
  const digitPatterns = digitSecrets.map((d) => new RegExp(d.split("").join("\\D{0,3}"), "g"));

  return (value: string): string => {
    if (!value) return value;
    let spans: RedactionSpan[] = [];
    try {
      spans = secretTextSpans(value, spanOptions);
    } catch {
      return HIDDEN;
    }
    let saturated = false;
    const pushBounded = (start: number, end: number) => {
      if (end <= start) return;
      if (spans.length >= MAX_SPANS) {
        // Merge existing spans before adding to prevent repeated 4-char matches from throwing DoS.
        spans = compactRedactionSpans(spans);
        if (spans.length >= MAX_SPANS) {
          saturated = true;
          return;
        }
      }
      spans.push({ start, end, replacement: HIDDEN });
    };
    if (literalPattern) {
      literalPattern.lastIndex = 0;
      for (let match = literalPattern.exec(value); match; match = literalPattern.exec(value)) {
        if (match[0].length > 0) pushBounded(match.index, match.index + match[0].length);
        else literalPattern.lastIndex += 1;
        if (saturated) return HIDDEN;
      }
    }
    for (const pattern of digitPatterns) {
      pattern.lastIndex = 0;
      for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
        if (match[0].length > 0) pushBounded(match.index, match.index + match[0].length);
        else pattern.lastIndex += 1;
        if (saturated) return HIDDEN;
      }
    }
    return renderRedactionSpans(value, spans);
  };
}

function secretsSnapshotEqual(prev: string[] | null, next: readonly string[]): boolean {
  if (prev === null || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

export interface RedactorLimits {
  string?: number;
  payload?: number;
  minimumSecretLength?: number;
}

function compileRedactor(secrets: string[] = [], limits: RedactorLimits = {}) {
  const stringLimit = Math.min(64_000, Math.max(100, limits.string ?? 8000));
  const payloadLimit = Math.min(160_000, Math.max(1000, limits.payload ?? PAYLOAD_DEFAULT_BYTES));
  const redactText = compileSecretTextFn(secrets, limits.minimumSecretLength);

  return function redact(value: unknown): unknown {
    let nodes = 0;
    let fragments = 0;
    let scanned = 0;
    const seen = new WeakSet<object>();

    function embedded(input: string, depth: number): string {
      if (scanned + input.length > 512_000) return "[structured data omitted]";
      scanned += input.length;
      const bounded = input.slice(0, 64_000);
      let result = "";
      let offset = 0;
      const openings = /\{(?=\s*["}])|\[(?=\s*(?:[\[\]{"\d-]|true\b|false\b|null\b))/g;
      for (let match = openings.exec(bounded); match; match = openings.exec(bounded)) {
        const start = match.index;
        result += redactText(bounded.slice(offset, start));
        if (++fragments > 32) return result + "[structured data omitted]";
        const stack: string[] = [];
        let quoted = false;
        let escaped = false;
        let complete = false;
        let end = start;
        for (; end < bounded.length; end += 1) {
          const char = bounded[end];
          if (quoted) {
            if (escaped) escaped = false;
            else if (char === "\\") escaped = true;
            else if (char === '"') quoted = false;
          } else if (char === '"') {
            quoted = true;
          } else if (char === "{" || char === "[") {
            stack.push(char === "{" ? "}" : "]");
          } else if (char === "}" || char === "]") {
            if (stack.pop() !== char) break;
            if (stack.length === 0) {
              complete = true;
              end += 1;
              break;
            }
          }
        }
        if (!complete) return result + "[incomplete structured data omitted]";
        try {
          result += JSON.stringify(visit(JSON.parse(bounded.slice(start, end)), depth + 1));
        } catch {
          result += "[invalid structured data omitted]";
        }
        offset = end;
        openings.lastIndex = end;
      }
      return (
        result +
        redactText(bounded.slice(offset)) +
        (input.length > bounded.length ? " [truncated]" : "")
      );
    }

    function visit(item: unknown, depth: number): unknown {
      if (++nodes > 1200 || depth > 12) return "[truncated]";
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
          if (trimmed.length >= 64_000) return "[oversized JSON payload omitted]";
          try {
            return visit(JSON.parse(trimmed), depth + 1);
          } catch {
            // Fall through to embedded fragment scan.
          }
        }
        const safe = embedded(item, depth);
        return safe.length > stringLimit ? safe.slice(0, stringLimit) + " [truncated]" : safe;
      }
      if (item === null || typeof item === "boolean") return item;
      if (typeof item === "number") return Number.isFinite(item) ? item : null;
      if (typeof item !== "object") return "[omitted]";
      if (seen.has(item)) return "[circular]";
      seen.add(item);
      if (Buffer.isBuffer(item) || item instanceof Uint8Array) return "[binary omitted]";
      if (item instanceof Date) return Number.isFinite(item.getTime()) ? item.toISOString() : null;
      if (Array.isArray(item)) {
        if (item.length > 1 && typeof item[0] === "string" && secretField(item[0])) {
          return [redactText(item[0]), HIDDEN];
        }
        const result = item.slice(0, 100).map((entry) => visit(entry, depth + 1));
        if (item.length > 100) result.push("[truncated]");
        return result;
      }
      const result: Record<string, unknown> = Object.create(null);
      const namedSecret =
        "name" in item && typeof item.name === "string" && secretField(item.name);
      for (const [key, entry] of Object.entries(item).slice(0, 100)) {
        result[redactText(key)] =
          secretField(key) || (namedSecret && key === "value")
            ? HIDDEN
            : (key === "data" &&
                  "type" in item &&
                  ["image", "audio", "base64"].includes(String(item.type))) ||
                ["image_url", "audio_url", "base64"].includes(key)
              ? "[binary omitted]"
              : visit(entry, depth + 1);
      }
      return result;
    }

    const safe = visit(value, 0);
    const encoded = JSON.stringify(safe);
    if (Buffer.byteLength(encoded) <= payloadLimit) return safe;
    let preview = encoded.slice(0, 8000);
    while (Buffer.byteLength(JSON.stringify({ preview, truncated: true })) > payloadLimit) {
      preview = preview.slice(0, Math.floor(preview.length * 0.8));
    }
    return { preview, truncated: true };
  };
}

export function createRedactor(secrets: string[] = [], limits: RedactorLimits = {}) {
  let prev: string[] | null = null;
  let redact: ReturnType<typeof compileRedactor> | null = null;
  return (value: unknown): unknown => {
    if (!redact || !secretsSnapshotEqual(prev, secrets)) {
      prev = [...secrets];
      redact = compileRedactor(prev, limits);
    }
    return redact(value);
  };
}

export function createTextRedactor(
  secrets: string[] = [],
  options: SecretTextSpanOptions & { minimumSecretLength?: number } = {},
) {
  let prev: string[] | null = null;
  let textFn: ((value: string) => string) | null = null;
  return (value: string): string => {
    if (!textFn || !secretsSnapshotEqual(prev, secrets)) {
      prev = [...secrets];
      textFn = compileSecretTextFn(prev, options.minimumSecretLength, options);
    }
    return textFn(value);
  };
}

export function createErrorRedactor(secrets: string[] = []) {
  const redact = createRedactor(secrets, { string: 64_000, payload: 160_000, minimumSecretLength: 4 });
  return (text: string): string => {
    const safe = redact(text);
    return typeof safe === "string" ? safe : JSON.stringify(safe);
  };
}

export function redactErrorValue(err: unknown, secrets: string[] = []): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return createErrorRedactor(secrets)(raw);
}

/**
 * Recursively strips secret-named object keys, `{ name, value }` pairs, and `[key, value]` tuples.
 * Cycle-safe via WeakSet and prototype-safe via Object.create(null).
 */
export function withoutSecretKeys(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > 1 && typeof value[0] === "string" && secretField(value[0])) {
      return [value[0], HIDDEN];
    }
    return value.map((entry) => withoutSecretKeys(entry, seen));
  }
  const namedSecret =
    "name" in value && typeof value.name === "string" && secretField(value.name);
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    out[key] =
      secretField(key) || (namedSecret && key === "value")
        ? HIDDEN
        : withoutSecretKeys(entry, seen);
  }
  return out;
}

const SECRET_TOKEN_ONLY_RE = new RegExp(TOKEN_SHAPES, "i");

/**
 * Returns true if `text` contains recognizable API/token shapes, URL userinfo credentials,
 * auth headers, secret JSON/query assignments, or a Luhn-valid payment card number.
 */
export function containsSecretOrCard(text: string): boolean {
  if (!text) return false;
  if (
    SECRET_TOKEN_ONLY_RE.test(text) ||
    new RegExp(PRIVATE_USER_INFO_RE.source, "i").test(text) ||
    new RegExp(PRIVATE_HEADER_RE.source, "i").test(text) ||
    new RegExp(PRIVATE_JSON_SECRET_RE.source, "i").test(text) ||
    new RegExp(PRIVATE_QUERY_RE.source, "i").test(text)
  ) {
    return true;
  }
  const cardRe = new RegExp(CARD_CANDIDATE_RE.source, "gu");
  for (let m = cardRe.exec(text); m; m = cardRe.exec(text)) {
    if (isLuhnCard(m[0])) return true;
  }
  return false;
}
