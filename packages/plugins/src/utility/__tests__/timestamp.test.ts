import { DateTime } from 'luxon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { command as utilityCommand } from '../commands/utility';
import {
  isValidIanaTimezone,
  listIanaTimezones,
  parseTimestampInput,
  TIMESTAMP_INPUT_EXAMPLES,
  TimestampParseError,
} from '../timestamp';

describe('listIanaTimezones / isValidIanaTimezone', () => {
  it('lists a non-trivial number of IANA zones including common ones', () => {
    const zones = listIanaTimezones();
    expect(zones.length).toBeGreaterThan(100);
    expect(zones).toContain('America/New_York');
    expect(zones).toContain('Europe/London');
  });

  it('accepts UTC and known IANA zones, rejects garbage', () => {
    expect(isValidIanaTimezone('UTC')).toBe(true);
    expect(isValidIanaTimezone('America/New_York')).toBe(true);
    expect(isValidIanaTimezone('Not/AZone')).toBe(false);
    expect(isValidIanaTimezone('')).toBe(false);
  });
});

describe('parseTimestampInput', () => {
  it('parses ISO 8601 dates', () => {
    const dt = parseTimestampInput('2027-03-05T15:00:00', 'UTC');
    expect(dt.isValid).toBe(true);
    expect(dt.year).toBe(2027);
    expect(dt.month).toBe(3);
    expect(dt.day).toBe(5);
    expect(dt.hour).toBe(15);
  });

  it('parses "yyyy-MM-dd HH:mm" in the given zone', () => {
    const dt = parseTimestampInput('2027-03-05 15:00', 'America/New_York');
    expect(dt.isValid).toBe(true);
    expect(dt.zoneName).toBe('America/New_York');
    expect(dt.hour).toBe(15);
  });

  it('parses a date-only string as midnight in the given zone', () => {
    const dt = parseTimestampInput('2027-03-05', 'UTC');
    expect(dt.hour).toBe(0);
    expect(dt.minute).toBe(0);
  });

  it('parses a natural-language-ish explicit format', () => {
    const dt = parseTimestampInput('March 5, 2027 3:00 PM', 'UTC');
    expect(dt.isValid).toBe(true);
    expect(dt.year).toBe(2027);
    expect(dt.month).toBe(3);
    expect(dt.day).toBe(5);
    expect(dt.hour).toBe(15);
  });

  it("parses a time-only string against today's date", () => {
    const dt = parseTimestampInput('15:00', 'UTC');
    expect(dt.isValid).toBe(true);
    expect(dt.hour).toBe(15);
    expect(dt.minute).toBe(0);
  });

  it('defaults to UTC when no zone is given', () => {
    const dt = parseTimestampInput('2027-03-05T15:00:00');
    expect(dt.zoneName).toBe('UTC');
  });

  it('throws TimestampParseError for an invalid timezone', () => {
    expect(() => parseTimestampInput('2027-03-05', 'Not/AZone')).toThrow(TimestampParseError);
  });

  it('throws TimestampParseError for empty input', () => {
    expect(() => parseTimestampInput('   ')).toThrow(TimestampParseError);
  });

  it('throws TimestampParseError for unparseable text', () => {
    expect(() => parseTimestampInput('not a date at all !!', 'UTC')).toThrow(TimestampParseError);
  });
});

const TIMESTAMP_OPTION_DESCRIPTION = 'Date/time, e.g. "2027-03-05 15:00" or "March 5 2027 3pm"';

describe('timestamp option hint', () => {
  it('parses every TIMESTAMP_INPUT_EXAMPLES entry', () => {
    for (const example of TIMESTAMP_INPUT_EXAMPLES) {
      expect(() => parseTimestampInput(example, 'UTC')).not.toThrow();
    }

    const utc = parseTimestampInput('March 5 2027 3pm', 'UTC');
    expect(utc.toISO()).toBe('2027-03-05T15:00:00.000Z');
    expect(utc.hour).toBe(15);
    expect(utc.minute).toBe(0);

    const denver = parseTimestampInput('March 5 2027 3pm', 'America/Denver');
    expect(denver.toISO()).toBe('2027-03-05T15:00:00.000-07:00');
    expect(denver.zoneName).toBe('America/Denver');
    expect(denver.hour).toBe(15);
    expect(denver.minute).toBe(0);
  });

  it('parses every example quoted in the parse-error message', () => {
    let message = '';
    try {
      parseTimestampInput('not a date at all !!', 'UTC');
    } catch (err) {
      expect(err).toBeInstanceOf(TimestampParseError);
      message = err instanceof Error ? err.message : '';
    }

    expect(message).toBe(
      'Could not parse "not a date at all !!" as a date/time. Try something like "2027-03-05 15:00", "March 5 2027 3:00 PM", or "15:00".',
    );

    const examples = [...(message.split('Try something like ')[1] ?? '').matchAll(/"([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      expect(() => parseTimestampInput(example ?? '', 'UTC')).not.toThrow();
    }
  });

  it.each([
    ['March 5 2027 3pm', 15, 0],
    ['Mar 5, 2027 3 PM', 15, 0],
    ['march 5, 2027 3:30pm', 15, 30],
    ['Mar 5 2027 3pm', 15, 0],
    ['March 5, 2027 3 pm', 15, 0],
    ['March  5  2027  3pm', 15, 0],
  ] as const)('%s is 2027-03-05 %i:%i in the given zone', (input, hour, minute) => {
    for (const zone of ['UTC', 'America/Denver'] as const) {
      const dt = parseTimestampInput(input, zone);
      expect(dt.zoneName).toBe(zone);
      expect(dt.year).toBe(2027);
      expect(dt.month).toBe(3);
      expect(dt.day).toBe(5);
      expect(dt.hour).toBe(hour);
      expect(dt.minute).toBe(minute);
      expect(dt.second).toBe(0);
    }
  });

  it('builds the timestamp option description from TIMESTAMP_INPUT_EXAMPLES', () => {
    const json = utilityCommand.data.toJSON();
    const timestamp = json.options?.find((option) => option.name === 'timestamp') as
      { options?: { name: string; description?: string }[] } | undefined;
    const description = timestamp?.options?.find((option) => option.name === 'text')?.description;

    expect(description).toBe(TIMESTAMP_OPTION_DESCRIPTION);
    expect(description).toBe(
      `Date/time, e.g. "${TIMESTAMP_INPUT_EXAMPLES[0]}" or "${TIMESTAMP_INPUT_EXAMPLES[1]}"`,
    );
  });
});

describe('inputs that already parsed keep the original result', () => {
  // Clock fixed at 2026-06-15T18:00:00.000Z so time-only strings ("15:00", "3 pm") have a stable date.
  // Expected instants were recorded from the original parser on main (324b582) before this change.
  const fixedNow = Date.UTC(2026, 5, 15, 18, 0, 0);

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    // ISO date
    ['2027-03-05', 'UTC', '2027-03-05T00:00:00.000Z'],
    ['2027-03-05', 'America/Denver', '2027-03-05T00:00:00.000-07:00'],
    // ISO datetime with offset
    ['2027-03-05T15:00:00-07:00', 'UTC', '2027-03-05T22:00:00.000Z'],
    ['2027-03-05T15:00:00-07:00', 'America/Denver', '2027-03-05T15:00:00.000-07:00'],
    // RFC 2822
    ['Fri, 05 Mar 2027 15:00:00 +0000', 'UTC', '2027-03-05T15:00:00.000Z'],
    ['Fri, 05 Mar 2027 15:00:00 +0000', 'America/Denver', '2027-03-05T08:00:00.000-07:00'],
    // yyyy-MM-dd HH:mm
    ['2027-03-05 15:00', 'UTC', '2027-03-05T15:00:00.000Z'],
    ['2027-03-05 15:00', 'America/Denver', '2027-03-05T15:00:00.000-07:00'],
    // MM/dd/yyyy h:mm a
    ['03/05/2027 3:00 PM', 'UTC', '2027-03-05T15:00:00.000Z'],
    ['03/05/2027 3:00 PM', 'America/Denver', '2027-03-05T15:00:00.000-07:00'],
    // MMMM d, yyyy h:mm a
    ['March 5, 2027 3:00 PM', 'UTC', '2027-03-05T15:00:00.000Z'],
    ['March 5, 2027 3:00 PM', 'America/Denver', '2027-03-05T15:00:00.000-07:00'],
    ['March 5, 2027 3:00 pm', 'UTC', '2027-03-05T15:00:00.000Z'],
    ['March 5, 2027 3:00 pm', 'America/Denver', '2027-03-05T15:00:00.000-07:00'],
    // d MMMM yyyy HH:mm
    ['5 March 2027 15:00', 'UTC', '2027-03-05T15:00:00.000Z'],
    ['5 March 2027 15:00', 'America/Denver', '2027-03-05T15:00:00.000-07:00'],
    // date-only forms
    ['2027/03/05', 'UTC', '2027-03-05T00:00:00.000Z'],
    ['2027/03/05', 'America/Denver', '2027-03-05T00:00:00.000-07:00'],
    ['03/05/2027', 'UTC', '2027-03-05T00:00:00.000Z'],
    ['03/05/2027', 'America/Denver', '2027-03-05T00:00:00.000-07:00'],
    ['3/5/2027', 'UTC', '2027-03-05T00:00:00.000Z'],
    ['3/5/2027', 'America/Denver', '2027-03-05T00:00:00.000-07:00'],
    ['March 5, 2027', 'UTC', '2027-03-05T00:00:00.000Z'],
    ['March 5, 2027', 'America/Denver', '2027-03-05T00:00:00.000-07:00'],
    ['March 5 2027', 'UTC', '2027-03-05T00:00:00.000Z'],
    ['March 5 2027', 'America/Denver', '2027-03-05T00:00:00.000-07:00'],
    ['Mar 5, 2027', 'UTC', '2027-03-05T00:00:00.000Z'],
    ['Mar 5, 2027', 'America/Denver', '2027-03-05T00:00:00.000-07:00'],
    ['5 March 2027', 'UTC', '2027-03-05T00:00:00.000Z'],
    ['5 March 2027', 'America/Denver', '2027-03-05T00:00:00.000-07:00'],
    // time-only, against the fixed clock above
    ['15:00', 'UTC', '2026-06-15T15:00:00.000Z'],
    ['15:00', 'America/Denver', '2026-06-15T15:00:00.000-06:00'],
    ['3 pm', 'UTC', '2026-06-15T15:00:00.000Z'],
    ['3 pm', 'America/Denver', '2026-06-15T15:00:00.000-06:00'],
  ] as const)('%j in %s', (input, zone, iso) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fixedNow);
    expect(parseTimestampInput(input, zone).toISO()).toBe(iso);
  });

  // These rows go through Date.parse, which reads them in the machine's local zone,
  // so the wall-clock parts are checked locally.
  it.each([
    ['Mar 5 2027', 'UTC', 0],
    ['Mar 5 2027', 'America/Denver', 0],
    ['March  5,  2027  3:00 PM', 'UTC', 15],
    ['March  5,  2027  3:00 PM', 'America/Denver', 15],
    ['March  5  2027', 'UTC', 0],
    ['March  5  2027', 'America/Denver', 0],
    ['2027-03-05  15:00', 'UTC', 15],
    ['2027-03-05  15:00', 'America/Denver', 15],
  ] as const)('%j in %s', (input, zone, hour) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fixedNow);
    expect(Number.isNaN(Date.parse(input))).toBe(false);
    const result = parseTimestampInput(input, zone);
    expect(result.toISO()).toBe(DateTime.fromMillis(Date.parse(input), { zone }).toISO());
    const local = result.setZone('local');
    expect(local.year).toBe(2027);
    expect(local.month).toBe(3);
    expect(local.day).toBe(5);
    expect(local.hour).toBe(hour);
    expect(local.minute).toBe(0);
  });
});
