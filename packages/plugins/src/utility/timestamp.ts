// Date/time text parsing for `/utility timestamp` and IANA timezone validation for `/utility timezone`.
import { DateTime } from 'luxon';

export class TimestampParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimestampParseError';
  }
}

const DEFAULT_ZONE = 'UTC';

/**
 * Samples quoted by the `/utility timestamp` text option. The option description is built from these,
 * and each one has to parse.
 */
export const TIMESTAMP_INPUT_EXAMPLES = ['2027-03-05 15:00', 'March 5 2027 3pm'] as const;

/** Quoted by the parse-error message. The rendered sentence must stay stable. */
const TIMESTAMP_PARSE_ERROR_EXAMPLES = ['2027-03-05 15:00', 'March 5 2027 3:00 PM', '15:00'] as const;

/** Every IANA timezone name the current Node runtime knows about (used for validation and autocomplete). */
export function listIanaTimezones(): string[] {
  return Intl.supportedValuesOf('timeZone');
}

const ZONE_SET = new Set(listIanaTimezones());

/** True if `zone` is a recognized IANA timezone identifier (e.g. `America/New_York`, `Europe/Berlin`, `UTC`). */
export function isValidIanaTimezone(zone: string): boolean {
  if (zone === 'UTC') return true;
  return ZONE_SET.has(zone);
}

// Explicit formats tried (in order) against luxon's strict `fromFormat`, each combined with the target zone.
// Ordered from most to least specific so an unambiguous match wins before a looser one is attempted.
// Legacy lists are the formats that already parsed, tried on the untouched trimmed text so those winners stay.
const LEGACY_DATE_TIME_FORMATS = [
  'yyyy-MM-dd HH:mm:ss',
  'yyyy-MM-dd HH:mm',
  "yyyy-MM-dd'T'HH:mm:ss",
  "yyyy-MM-dd'T'HH:mm",
  'yyyy/MM/dd HH:mm:ss',
  'yyyy/MM/dd HH:mm',
  'MM/dd/yyyy HH:mm:ss',
  'MM/dd/yyyy HH:mm',
  'MM/dd/yyyy h:mm a',
  'M/d/yyyy h:mm a',
  'MMMM d, yyyy h:mm a',
  'MMMM d yyyy h:mm a',
  'MMM d, yyyy h:mm a',
  'd MMMM yyyy HH:mm',
];

// Hour-only and glued-meridiem forms, plus the bare `MMM d yyyy` shapes the legacy list did not have.
// Appended after the legacy formats so a string that matches an older format still hits that format first.
const ADDED_DATE_TIME_FORMATS = [
  'MMMM d, yyyy h:mma',
  'MMMM d, yyyy h a',
  'MMMM d, yyyy ha',
  'MMMM d yyyy h:mma',
  'MMMM d yyyy h a',
  'MMMM d yyyy ha',
  'MMM d, yyyy h:mma',
  'MMM d, yyyy h a',
  'MMM d, yyyy ha',
  'MMM d yyyy h:mm a',
  'MMM d yyyy h:mma',
  'MMM d yyyy h a',
  'MMM d yyyy ha',
];

const DATE_TIME_FORMATS = [...LEGACY_DATE_TIME_FORMATS, ...ADDED_DATE_TIME_FORMATS];

const LEGACY_DATE_ONLY_FORMATS = [
  'yyyy-MM-dd',
  'yyyy/MM/dd',
  'MM/dd/yyyy',
  'M/d/yyyy',
  'MMMM d, yyyy',
  'MMMM d yyyy',
  'MMM d, yyyy',
  'd MMMM yyyy',
];

const DATE_ONLY_FORMATS = [...LEGACY_DATE_ONLY_FORMATS, 'MMM d yyyy'];

const TIME_ONLY_FORMATS = ['HH:mm:ss', 'HH:mm', 'h:mm a', 'h a', 'ha'];

function tryFormats(text: string, formats: readonly string[], zone: string): DateTime | null {
  for (const format of formats) {
    const parsed = DateTime.fromFormat(text, format, { zone });
    if (parsed.isValid) return parsed;
  }
  return null;
}

function parseExplicitFormats(
  text: string,
  zone: string,
  dateTimeFormats: readonly string[],
  dateOnlyFormats: readonly string[],
): DateTime | null {
  return tryFormats(text, dateTimeFormats, zone) ?? tryFormats(text, dateOnlyFormats, zone);
}

/**
 * Candidates for explicit date+time and date-only format attempts only. ISO, RFC 2822, time-only, and
 * `Date.parse` keep the trimmed text. Collapses whitespace runs, uppercases am/pm for luxon's `a` token,
 * and adds a second candidate with the comma after the day removed when one is present.
 */
function explicitFormatCandidates(text: string): string[] {
  const collapsed = text.replace(/\s+/g, ' ').replace(/([ap])m\b/gi, (meridiem) => meridiem.toUpperCase());
  const candidates = [collapsed];
  const monthFirst = collapsed.replace(/^([A-Za-z]+)\s+(\d{1,2}),\s*/, '$1 $2 ');
  const dayFirst = collapsed.replace(/^(\d{1,2}),\s*/, '$1 ');
  const withoutDayComma = (monthFirst !== collapsed ? monthFirst : dayFirst).replace(/\s+/g, ' ').trim();
  if (withoutDayComma !== collapsed) candidates.push(withoutDayComma);
  return candidates;
}

function timestampParseError(rawInput: string): TimestampParseError {
  const [iso, month, time] = TIMESTAMP_PARSE_ERROR_EXAMPLES;
  return new TimestampParseError(
    `Could not parse "${rawInput}" as a date/time. Try something like "${iso}", "${month}", or "${time}".`,
  );
}

/**
 * Parses free-form date/time text into a `DateTime` in `zone` (default `UTC`). Tries, in order: ISO 8601,
 * RFC 2822, a curated list of common explicit date+time / date-only / time-only formats (date-only implies
 * midnight; time-only implies today's date in `zone`), and finally the platform's native `Date.parse` as a
 * last resort (its interpretation of a bare timezone offset, if any, always wins over `zone`). Throws
 * `TimestampParseError` with a user-facing message listing example formats if nothing matches.
 *
 * Text that none of those steps accept is retried against the expanded month-name formats using
 * `explicitFormatCandidates`. The retry does not run when an earlier step already matched, so inputs that
 * already parsed — including ones `Date.parse` accepts — keep the same instant.
 */
export function parseTimestampInput(rawInput: string, zone = DEFAULT_ZONE): DateTime {
  const text = rawInput.trim();
  if (text.length === 0) {
    throw new TimestampParseError('Please provide a date/time to parse.');
  }
  if (!isValidIanaTimezone(zone)) {
    throw new TimestampParseError(
      `"${zone}" is not a recognized IANA timezone (e.g. "America/New_York", "Europe/London", "UTC").`,
    );
  }

  const iso = DateTime.fromISO(text, { zone });
  if (iso.isValid) return iso;

  const rfc2822 = DateTime.fromRFC2822(text, { zone });
  if (rfc2822.isValid) return rfc2822;

  const historical = parseExplicitFormats(text, zone, LEGACY_DATE_TIME_FORMATS, LEGACY_DATE_ONLY_FORMATS);
  if (historical) return historical;

  const timeOnly = tryFormats(text, TIME_ONLY_FORMATS, zone);
  if (timeOnly) {
    const now = DateTime.now().setZone(zone);
    return now.set({ hour: timeOnly.hour, minute: timeOnly.minute, second: timeOnly.second, millisecond: 0 });
  }

  const nativeMs = Date.parse(text);
  if (!Number.isNaN(nativeMs)) {
    return DateTime.fromMillis(nativeMs, { zone });
  }

  for (const candidate of explicitFormatCandidates(text)) {
    const parsed = parseExplicitFormats(candidate, zone, DATE_TIME_FORMATS, DATE_ONLY_FORMATS);
    if (parsed) return parsed;
  }

  throw timestampParseError(rawInput);
}
