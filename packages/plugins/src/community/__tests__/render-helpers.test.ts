import { describe, expect, it } from 'vitest';
import { ButtonStyle } from 'discord.js';
import { discordTimestamp } from '@pavisie/core';
import type { CommunityEvent, EventRsvp, Poll, PollOption, PollVote, Suggestion } from '@pavisie/database';
import en from '../locales/en.json';
import {
  buildEventComponents,
  buildEventEmbed,
  buildGiveawayComponents,
  buildPollComponents,
  buildPollEmbed,
  buildSuggestionEmbed,
  summarizeRsvps,
  tallyPollFromRows,
} from '../render';

/** Same bundle walk the giveaway embed tests use, so these assertions follow the English locale file. */
function realT(key: string, vars?: Record<string, string | number>): string {
  const parts = key.split('.');
  let node: unknown = en;
  for (const part of parts) {
    if (node && typeof node === 'object' && part in (node as Record<string, unknown>)) {
      node = (node as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  if (typeof node !== 'string') return key;
  let out = node;
  if (vars) {
    for (const [name, value] of Object.entries(vars)) out = out.replaceAll(`{${name}}`, String(value));
  }
  return out;
}

const WHEN = new Date('2026-11-23T19:00:00.000Z');

function poll(partial: Partial<Poll> = {}): Poll {
  return {
    id: 'poll-render-helpers',
    guildId: 'guild-render-helpers',
    channelId: 'ch-render-helpers',
    messageId: 'msg-render-helpers',
    question: 'Ship it?',
    anonymous: false,
    multiSelect: false,
    endsAt: null,
    closed: false,
    createdBy: 'user-host',
    createdAt: WHEN,
    updatedAt: WHEN,
    ...partial,
  } as Poll;
}

function option(partial: Pick<PollOption, 'id' | 'label' | 'position'> & Partial<PollOption>): PollOption {
  return {
    pollId: 'poll-render-helpers',
    emoji: null,
    ...partial,
  } as PollOption;
}

function vote(partial: Pick<PollVote, 'optionId' | 'userId'> & Partial<PollVote>): PollVote {
  return {
    id: `vote-${partial.userId}-${partial.optionId}`,
    pollId: 'poll-render-helpers',
    createdAt: WHEN,
    ...partial,
  } as PollVote;
}

function rsvp(status: EventRsvp['status'], userId: string): EventRsvp {
  return {
    id: `rsvp-${userId}-${status}`,
    eventId: 'event-render-helpers',
    userId,
    status,
    createdAt: WHEN,
    updatedAt: WHEN,
  } as EventRsvp;
}

describe('tallyPollFromRows', () => {
  // Passed out of position order so the cases below also check the sort.
  const options = [
    option({ id: 'opt-b', label: 'Beta', position: 1 }),
    option({ id: 'opt-a', label: 'Alpha', position: 0 }),
    option({ id: 'opt-c', label: 'Gamma', position: 2 }),
  ];

  it('returns a zero tally, in position order, when there are no votes', () => {
    expect(tallyPollFromRows(poll(), options, [])).toEqual([
      { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 0, voterIds: [] },
      { optionId: 'opt-b', label: 'Beta', position: 1, votes: 0, voterIds: [] },
      { optionId: 'opt-c', label: 'Gamma', position: 2, votes: 0, voterIds: [] },
    ]);
  });

  it('counts votes spread across options and keeps voters in row order', () => {
    // No percentage is computed here. buildPollEmbed rounds (votes / total) * 100, so 1 of 3
    // votes would display as 33% and 2 of 3 as 67%. This helper keeps the raw counts.
    const votes = [
      vote({ optionId: 'opt-b', userId: 'u2' }),
      vote({ optionId: 'opt-a', userId: 'u1' }),
      vote({ optionId: 'opt-a', userId: 'u3' }),
    ];
    expect(tallyPollFromRows(poll(), options, votes)).toEqual([
      { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 2, voterIds: ['u1', 'u3'] },
      { optionId: 'opt-b', label: 'Beta', position: 1, votes: 1, voterIds: ['u2'] },
      { optionId: 'opt-c', label: 'Gamma', position: 2, votes: 0, voterIds: [] },
    ]);
  });

  it('sorts options by position when the input order and the positions disagree', () => {
    const scrambled = [
      option({ id: 'late', label: 'Late', position: 10 }),
      option({ id: 'early', label: 'Early', position: 2 }),
      option({ id: 'mid', label: 'Mid', position: 7 }),
    ];
    const tallies = tallyPollFromRows(poll(), scrambled, [vote({ optionId: 'late', userId: 'u1' })]);
    expect(tallies.map((tally) => [tally.optionId, tally.position, tally.votes])).toEqual([
      ['early', 2, 0],
      ['mid', 7, 0],
      ['late', 10, 1],
    ]);
  });

  it('ignores votes that point at an unknown option id', () => {
    const votes = [
      vote({ optionId: 'missing', userId: 'u9' }),
      vote({ optionId: 'opt-a', userId: 'u1' }),
      vote({ optionId: 'also-missing', userId: 'u1' }),
    ];
    expect(tallyPollFromRows(poll(), options, votes)).toEqual([
      { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 1, voterIds: ['u1'] },
      { optionId: 'opt-b', label: 'Beta', position: 1, votes: 0, voterIds: [] },
      { optionId: 'opt-c', label: 'Gamma', position: 2, votes: 0, voterIds: [] },
    ]);
  });

  it('returns no tallies when the poll has no options, even if vote rows exist', () => {
    expect(tallyPollFromRows(poll(), [], [vote({ optionId: 'orphan', userId: 'u1' })])).toEqual([]);
  });

  it('omits voter ids when the poll is anonymous, including options with no votes', () => {
    const votes = [vote({ optionId: 'opt-a', userId: 'u1' }), vote({ optionId: 'opt-a', userId: 'u2' })];
    const tallies = tallyPollFromRows(poll({ anonymous: true }), options, votes);
    expect(tallies[0]).not.toHaveProperty('voterIds');
    expect(tallies).toEqual([
      { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 2 },
      { optionId: 'opt-b', label: 'Beta', position: 1, votes: 0 },
      { optionId: 'opt-c', label: 'Gamma', position: 2, votes: 0 },
    ]);
  });

  it('counts each selected option for one voter on a multi-select poll', () => {
    // multiSelect is not read. Each vote row is counted on its own option, same as a single-choice poll.
    const votes = [
      vote({ optionId: 'opt-a', userId: 'u1' }),
      vote({ optionId: 'opt-c', userId: 'u1' }),
      vote({ optionId: 'opt-c', userId: 'u2' }),
    ];
    const expected = [
      { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 1, voterIds: ['u1'] },
      { optionId: 'opt-b', label: 'Beta', position: 1, votes: 0, voterIds: [] },
      { optionId: 'opt-c', label: 'Gamma', position: 2, votes: 2, voterIds: ['u1', 'u2'] },
    ];
    expect(tallyPollFromRows(poll({ multiSelect: true }), options, votes)).toEqual(expected);
    expect(tallyPollFromRows(poll({ multiSelect: false }), options, votes)).toEqual(expected);
  });
});

describe('summarizeRsvps', () => {
  it('returns zeroes for an empty list', () => {
    expect(summarizeRsvps([])).toEqual({ going: 0, maybe: 0, declined: 0 });
  });

  it('counts a mix of GOING, MAYBE, and DECLINED', () => {
    const rsvps = [
      rsvp('DECLINED', 'u3'),
      rsvp('GOING', 'u1'),
      rsvp('MAYBE', 'u2'),
      rsvp('GOING', 'u4'),
      rsvp('MAYBE', 'u5'),
    ];
    expect(summarizeRsvps(rsvps)).toEqual({ going: 2, maybe: 2, declined: 1 });
  });

  it.each([
    ['GOING', { going: 2, maybe: 0, declined: 0 }],
    ['MAYBE', { going: 0, maybe: 2, declined: 0 }],
    ['DECLINED', { going: 0, maybe: 0, declined: 2 }],
  ] as const)('counts only %s when that is the only status present', (status, expected) => {
    expect(summarizeRsvps([rsvp(status, 'u1'), rsvp(status, 'u2')])).toEqual(expected);
  });
});

function statusValue(embed: ReturnType<typeof buildPollEmbed>): string | undefined {
  return embed.data.fields?.find((field) => field.name === 'Status')?.value;
}

describe('buildPollEmbed status', () => {
  const tallies = [{ optionId: 'opt-a', label: 'Alpha', position: 0, votes: 1 }];

  it('shows Closed when the poll is closed', () => {
    const embed = buildPollEmbed(poll({ closed: true, endsAt: WHEN }), tallies, realT);
    expect(statusValue(embed)).toBe('Closed');
  });

  it('shows a relative Ends timestamp while the poll is open', () => {
    const embed = buildPollEmbed(poll({ closed: false, endsAt: WHEN }), tallies, realT);
    expect(statusValue(embed)).toBe(`Ends ${discordTimestamp(WHEN, 'R')}`);
  });

  it('shows Open when the poll has no end time', () => {
    const embed = buildPollEmbed(poll({ endsAt: null, closed: false }), tallies, realT);
    expect(statusValue(embed)).toBe('Open');
  });
});

describe('buildPollEmbed fields', () => {
  const openTallies = [
    { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 3 },
    { optionId: 'opt-b', label: 'Beta', position: 1, votes: 1 },
  ];

  it('names Status, Total votes, and Settings on an open poll', () => {
    const embed = buildPollEmbed(poll({ closed: false }), openTallies, realT);
    expect(embed.data.fields?.map((field) => ({ name: field.name, inline: field.inline }))).toEqual([
      { name: 'Status', inline: true },
      { name: 'Total votes', inline: true },
      { name: 'Settings', inline: true },
    ]);
    expect(embed.data.fields?.find((field) => field.name === 'Total votes')?.value).toBe('4');
  });

  it('adds a Result field when the poll is closed', () => {
    const embed = buildPollEmbed(poll({ closed: true }), openTallies, realT);
    expect(embed.data.fields?.map((field) => ({ name: field.name, inline: field.inline }))).toEqual([
      { name: 'Status', inline: true },
      { name: 'Total votes', inline: true },
      { name: 'Settings', inline: true },
      { name: 'Result', inline: false },
    ]);
    expect(embed.data.fields?.find((field) => field.name === 'Result')?.value).toBe('Alpha (3 votes)');
  });

  it.each([
    [false, false, 'public votes · single choice'],
    [false, true, 'public votes · multiple choice'],
    [true, false, 'anonymous · single choice'],
    [true, true, 'anonymous · multiple choice'],
  ] as const)('settings when anonymous=%s and multiSelect=%s', (anonymous, multiSelect, expected) => {
    const embed = buildPollEmbed(poll({ anonymous, multiSelect }), openTallies, realT);
    expect(embed.data.fields?.find((field) => field.name === 'Settings')?.value).toBe(expected);
  });

  it('renders a tie from the locale, passing the votes label through', () => {
    const tied = [
      { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 2 },
      { optionId: 'opt-b', label: 'Beta', position: 1, votes: 2 },
    ];
    const embed = buildPollEmbed(poll({ closed: true }), tied, realT);
    expect(embed.data.fields?.find((field) => field.name === 'Result')?.value).toBe(
      'Tie: Alpha, Beta (2 votes each)',
    );

    const single = [
      { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 1 },
      { optionId: 'opt-b', label: 'Beta', position: 1, votes: 1 },
    ];
    const oneEach = buildPollEmbed(poll({ closed: true }), single, realT);
    expect(oneEach.data.fields?.find((field) => field.name === 'Result')?.value).toBe(
      'Tie: Alpha, Beta (1 vote each)',
    );
  });

  it('renders No votes when a closed poll received no votes', () => {
    const none = [
      { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 0 },
      { optionId: 'opt-b', label: 'Beta', position: 1, votes: 0 },
    ];
    const embed = buildPollEmbed(poll({ closed: true }), none, realT);
    expect(embed.data.fields?.find((field) => field.name === 'Result')?.value).toBe('No votes');
    expect(embed.data.description).toContain('**1. Alpha**');
  });

  it('uses the no-options description when there are no tallies', () => {
    const embed = buildPollEmbed(poll({ closed: false }), [], realT);
    expect(embed.data.description).toBe('_No options._');
    expect(embed.data.fields?.some((field) => field.name === 'Result')).toBe(false);
  });

  it('reads the remaining embed copy from the translator', () => {
    const tie = buildPollEmbed(
      poll({ closed: true, anonymous: true, multiSelect: false }),
      [
        { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 2 },
        { optionId: 'opt-b', label: 'Beta', position: 1, votes: 2 },
      ],
      (key) => `loc:${key}`,
    );
    expect(tie.data.fields?.map((field) => field.name)).toEqual([
      'loc:poll.embedStatus',
      'loc:poll.embedTotalVotes',
      'loc:poll.embedSettings',
      'loc:poll.embedResult',
    ]);
    expect(tie.data.fields?.find((field) => field.name === 'loc:poll.embedSettings')?.value).toBe(
      'loc:poll.flagAnonymous · loc:poll.flagSingle',
    );
    expect(tie.data.fields?.find((field) => field.name === 'loc:poll.embedResult')?.value).toBe(
      'loc:poll.resultTie',
    );

    const empty = buildPollEmbed(
      poll({ closed: true, anonymous: false, multiSelect: true }),
      [],
      (key) => `loc:${key}`,
    );
    expect(empty.data.description).toBe('loc:poll.embedNoOptions');
    expect(empty.data.fields?.find((field) => field.name === 'loc:poll.embedSettings')?.value).toBe(
      'loc:poll.flagPublic · loc:poll.flagMultiple',
    );
    expect(empty.data.fields?.find((field) => field.name === 'loc:poll.embedResult')?.value).toBe(
      'loc:poll.resultNoVotes',
    );
  });
});

describe('buildPollEmbed vote counts', () => {
  const counts = [
    { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 0 },
    { optionId: 'opt-b', label: 'Beta', position: 1, votes: 1 },
    { optionId: 'opt-c', label: 'Gamma', position: 2, votes: 2 },
  ];

  it('renders tally lines for 0, 1, and 2 votes from the English locale', () => {
    const embed = buildPollEmbed(poll(), counts, realT);
    expect(embed.data.description).toBe(
      [
        `**1. Alpha** — 0 votes (0%)\n${'░'.repeat(12)}`,
        `**2. Beta** — 1 vote (33%)\n${'█'.repeat(6)}${'░'.repeat(6)}`,
        `**3. Gamma** — 2 votes (67%)\n${'█'.repeat(12)}`,
      ].join('\n\n'),
    );
  });

  it('pluralizes a winner with 1 vote and with 3 votes', () => {
    const one = buildPollEmbed(
      poll({ closed: true }),
      [{ optionId: 'opt-a', label: 'Alpha', position: 0, votes: 1 }],
      realT,
    );
    expect(one.data.fields?.find((field) => field.name === 'Result')?.value).toBe('Alpha (1 vote)');

    const three = buildPollEmbed(
      poll({ closed: true }),
      [
        { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 3 },
        { optionId: 'opt-b', label: 'Beta', position: 1, votes: 1 },
      ],
      realT,
    );
    expect(three.data.fields?.find((field) => field.name === 'Result')?.value).toBe('Alpha (3 votes)');
  });

  it('pluralizes a tie with 1 vote each and with 2 votes each', () => {
    const oneEach = buildPollEmbed(
      poll({ closed: true }),
      [
        { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 1 },
        { optionId: 'opt-b', label: 'Beta', position: 1, votes: 1 },
      ],
      realT,
    );
    expect(oneEach.data.fields?.find((field) => field.name === 'Result')?.value).toBe(
      'Tie: Alpha, Beta (1 vote each)',
    );

    const twoEach = buildPollEmbed(
      poll({ closed: true }),
      [
        { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 2 },
        { optionId: 'opt-b', label: 'Beta', position: 1, votes: 2 },
      ],
      realT,
    );
    expect(twoEach.data.fields?.find((field) => field.name === 'Result')?.value).toBe(
      'Tie: Alpha, Beta (2 votes each)',
    );
  });

  it('appends +2 more when a non-anonymous option lists 12 voters', () => {
    const voterIds = Array.from({ length: 12 }, (_, index) => `user-${index + 1}`);
    const embed = buildPollEmbed(
      poll({ anonymous: false }),
      [{ optionId: 'opt-a', label: 'Alpha', position: 0, votes: 12, voterIds }],
      realT,
    );
    const shown = voterIds
      .slice(0, 10)
      .map((id) => `<@${id}>`)
      .join(', ');
    expect(embed.data.description).toContain(`\n> ${shown} +2 more`);
    expect(embed.data.description).not.toContain('<@user-11>');
    expect(embed.data.description).not.toContain('<@user-12>');
  });

  it('reads the vote-count and overflow keys from the translator', () => {
    const echoKey = (key: string, vars?: Record<string, string | number>) => {
      if (!vars) return `loc:${key}`;
      const rendered = Object.entries(vars)
        .map(([name, value]) => `${name}=${value}`)
        .join(';');
      return `loc:${key}(${rendered})`;
    };

    const lines = buildPollEmbed(poll(), counts, echoKey);
    expect(lines.data.description).toContain('loc:poll.voteCountOther(count=0)');
    expect(lines.data.description).toContain('loc:poll.voteCountOne(count=1)');
    expect(lines.data.description).toContain('loc:poll.voteCountOther(count=2)');

    const winnerOne = buildPollEmbed(
      poll({ closed: true }),
      [{ optionId: 'opt-a', label: 'Alpha', position: 0, votes: 1 }],
      echoKey,
    );
    expect(winnerOne.data.fields?.find((field) => field.name === 'loc:poll.embedResult')?.value).toBe(
      'Alpha (loc:poll.voteCountOne(count=1))',
    );

    const winnerThree = buildPollEmbed(
      poll({ closed: true }),
      [{ optionId: 'opt-a', label: 'Alpha', position: 0, votes: 3 }],
      echoKey,
    );
    expect(winnerThree.data.fields?.find((field) => field.name === 'loc:poll.embedResult')?.value).toBe(
      'Alpha (loc:poll.voteCountOther(count=3))',
    );

    const tieOne = buildPollEmbed(
      poll({ closed: true }),
      [
        { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 1 },
        { optionId: 'opt-b', label: 'Beta', position: 1, votes: 1 },
      ],
      echoKey,
    );
    expect(tieOne.data.fields?.find((field) => field.name === 'loc:poll.embedResult')?.value).toBe(
      'loc:poll.resultTie(labels=Alpha, Beta;votes=loc:poll.voteCountOne(count=1))',
    );

    const tieTwo = buildPollEmbed(
      poll({ closed: true }),
      [
        { optionId: 'opt-a', label: 'Alpha', position: 0, votes: 2 },
        { optionId: 'opt-b', label: 'Beta', position: 1, votes: 2 },
      ],
      echoKey,
    );
    expect(tieTwo.data.fields?.find((field) => field.name === 'loc:poll.embedResult')?.value).toBe(
      'loc:poll.resultTie(labels=Alpha, Beta;votes=loc:poll.voteCountOther(count=2))',
    );

    const voterIds = Array.from({ length: 12 }, (_, index) => `user-${index + 1}`);
    const overflow = buildPollEmbed(
      poll({ anonymous: false }),
      [{ optionId: 'opt-a', label: 'Alpha', position: 0, votes: 12, voterIds }],
      echoKey,
    );
    expect(overflow.data.description).toContain(' loc:poll.votersMore(count=2)');
  });
});

function event(partial: Partial<CommunityEvent> = {}): CommunityEvent {
  return {
    id: 'event-render-helpers',
    guildId: 'guild-render-helpers',
    channelId: 'ch-render-helpers',
    messageId: null,
    title: 'Game night',
    description: null,
    startsAt: WHEN,
    endsAt: null,
    hostId: 'user-host',
    discordEventId: null,
    reminderMinutes: [],
    createdAt: WHEN,
    updatedAt: WHEN,
    ...partial,
  };
}

describe('buildEventEmbed ends field', () => {
  const counts = { going: 1, maybe: 0, declined: 0 };

  it('includes an Ends field when the event has an end time', () => {
    const endsAt = new Date('2026-11-23T21:00:00.000Z');
    const embed = buildEventEmbed(event({ endsAt }), counts, realT);
    const ends = embed.data.fields?.find((field) => field.name === 'Ends');
    expect(ends).toMatchObject({ name: 'Ends', value: discordTimestamp(endsAt, 'F'), inline: true });
    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Starts', 'Ends', 'Host', 'RSVPs']);
  });

  it('omits the Ends field when the event has no end time', () => {
    const embed = buildEventEmbed(event({ endsAt: null }), counts, realT);
    expect(embed.data.fields?.some((field) => field.name === 'Ends')).toBe(false);
    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Starts', 'Host', 'RSVPs']);
  });

  it('renders English field names, RSVP counts, the calendar title, and the no-description fallback', () => {
    const endsAt = new Date('2026-11-23T21:00:00.000Z');
    const embed = buildEventEmbed(
      event({ endsAt, title: 'Game night', description: null, hostId: 'user-host' }),
      { going: 4, maybe: 2, declined: 7 },
      realT,
    );
    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Starts', 'Ends', 'Host', 'RSVPs']);
    expect(embed.data.fields?.find((field) => field.name === 'RSVPs')?.value).toBe(
      '✅ Going: 4 · ❔ Maybe: 2 · ❌ Declined: 7',
    );
    expect(embed.data.title).toBe('📅 Game night');
    expect(embed.data.description).toBe('_No description._');
  });

  it('prefixes a cancelled event title and leaves a written description in place', () => {
    const embed = buildEventEmbed(
      event({ title: 'Game night', description: 'Bring snacks' }),
      counts,
      realT,
      true,
    );
    expect(embed.data.title).toBe('🚫 Cancelled: Game night');
    expect(embed.data.description).toBe('Bring snacks');
  });

  it('reads the remaining embed copy from the translator', () => {
    const endsAt = new Date('2026-11-23T21:00:00.000Z');
    const embed = buildEventEmbed(
      event({ endsAt, title: 'Game night', description: null }),
      { going: 4, maybe: 2, declined: 7 },
      (key) => `loc:${key}`,
      true,
    );
    expect(embed.data.fields?.map((field) => field.name)).toEqual([
      'loc:event.embedStarts',
      'loc:event.embedEnds',
      'loc:event.embedHost',
      'loc:event.embedRsvps',
    ]);
    expect(embed.data.fields?.find((field) => field.name === 'loc:event.embedRsvps')?.value).toBe(
      'loc:event.embedRsvpCounts',
    );
    expect(embed.data.title).toBe('loc:event.embedTitleCancelled');
    expect(embed.data.description).toBe('loc:event.embedNoDescription');
  });
});

const SUGGESTION_STATUS_KEY = {
  PENDING: 'suggestions.statusPending',
  APPROVED: 'suggestions.statusApproved',
  DENIED: 'suggestions.statusDenied',
  IMPLEMENTED: 'suggestions.statusImplemented',
  CONSIDERING: 'suggestions.statusConsidering',
} as const;

const SUGGESTION_STATUS_ENGLISH = {
  PENDING: '🕗 Pending',
  APPROVED: '✅ Approved',
  DENIED: '❌ Denied',
  IMPLEMENTED: '🚀 Implemented',
  CONSIDERING: '🤔 Considering',
} as const;

function suggestion(partial: Partial<Suggestion> = {}): Suggestion {
  return {
    id: 'suggestion-render-helpers',
    guildId: 'guild-render-helpers',
    number: 7,
    authorId: 'user-author',
    channelId: 'ch-render-helpers',
    messageId: 'msg-render-helpers',
    content: 'Add a dark theme',
    status: 'PENDING',
    staffNote: null,
    threadId: null,
    upvotes: 3,
    downvotes: 1,
    deletedAt: null,
    createdAt: WHEN,
    updatedAt: WHEN,
    ...partial,
  };
}

describe('buildSuggestionEmbed', () => {
  it('renders the English title, field names, and vote line from the locale', () => {
    const embed = buildSuggestionEmbed(
      suggestion({
        number: 12,
        authorId: 'user-author',
        upvotes: 4,
        downvotes: 2,
        content: 'Add a dark theme',
      }),
      realT,
    );

    expect(realT('suggestions.embedTitle', { number: 12 })).toBe('Suggestion #12');
    expect(embed.data.title).toBe('Suggestion #12');
    expect(embed.data.title).toBe(realT('suggestions.embedTitle', { number: 12 }));
    expect(embed.data.description).toBe('Add a dark theme');

    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Author', 'Status', 'Votes']);
    expect(embed.data.fields?.map((field) => field.name)).toEqual([
      realT('suggestions.embedAuthor'),
      realT('suggestions.embedStatus'),
      realT('suggestions.embedVotesName'),
    ]);
    expect(embed.data.fields?.find((field) => field.name === 'Author')).toMatchObject({
      value: '<@user-author>',
      inline: true,
    });
    expect(embed.data.fields?.find((field) => field.name === 'Status')?.inline).toBe(true);

    const votes = embed.data.fields?.find((field) => field.name === 'Votes');
    expect(realT('suggestions.embedVotes', { up: 4, down: 2 })).toBe('👍 4 · 👎 2');
    expect(votes?.value).toBe('👍 4 · 👎 2');
    expect(votes?.value).toBe(realT('suggestions.embedVotes', { up: 4, down: 2 }));
    expect(votes?.inline).toBe(true);
  });

  it('resolves each suggestion status to its own English locale string', () => {
    for (const status of ['PENDING', 'APPROVED', 'DENIED', 'IMPLEMENTED', 'CONSIDERING'] as const) {
      const embed = buildSuggestionEmbed(suggestion({ status }), realT);
      const statusField = embed.data.fields?.find((field) => field.name === 'Status');
      const key = SUGGESTION_STATUS_KEY[status];
      const english = realT(key);

      expect(english).toBe(SUGGESTION_STATUS_ENGLISH[status]);
      expect(english).not.toBe(key);
      expect(statusField?.value).toBe(english);
      expect(statusField?.value).not.toBe(key);
    }
  });

  it('adds a staff note field when one is set', () => {
    const embed = buildSuggestionEmbed(suggestion({ staffNote: 'Needs a design pass' }), realT);
    const note = embed.data.fields?.find((field) => field.name === 'Staff note');

    expect(realT('suggestions.embedStaffNote')).toBe('Staff note');
    expect(note).toMatchObject({ name: 'Staff note', value: 'Needs a design pass' });
    expect(note?.name).toBe(realT('suggestions.embedStaffNote'));
    expect(embed.data.fields?.map((field) => field.name)).toEqual([
      'Author',
      'Status',
      'Votes',
      'Staff note',
    ]);
  });

  it('omits the staff note field when there is no note', () => {
    const embed = buildSuggestionEmbed(suggestion({ staffNote: null }), realT);
    expect(
      embed.data.fields?.some(
        (field) => field.name === 'Staff note' || field.name === realT('suggestions.embedStaffNote'),
      ),
    ).toBe(false);
    expect(embed.data.fields).toHaveLength(3);
  });
});

type ButtonJson = { label?: string; custom_id?: string; style?: number };

function buttonsOf(rows: { components: { toJSON(): unknown }[] }[]): ButtonJson[] {
  return rows.flatMap((row) => row.components.map((button) => button.toJSON() as ButtonJson));
}

describe('buildGiveawayComponents', () => {
  it('labels the enter button from the English locale and keeps its custom id', () => {
    const [button] = buttonsOf(buildGiveawayComponents('gw-1', realT, false));
    const english = realT('giveaway.buttonEnter');

    expect(english).toBe('🎉 Enter');
    expect(english).not.toBe('giveaway.buttonEnter');
    expect(button?.label).toBe(english);
    expect(button?.label).not.toBe('giveaway.buttonEnter');
    expect(button?.custom_id).toBe('community:gw-enter:gw-1');
    expect(button?.style).toBe(ButtonStyle.Success);
  });

  it('returns no buttons once the giveaway has ended', () => {
    expect(buildGiveawayComponents('gw-1', realT, true)).toEqual([]);
  });
});

describe('buildEventComponents', () => {
  it('labels each RSVP button from the English locale and keeps its custom id', () => {
    const buttons = buttonsOf(buildEventComponents('ev-1', realT, false));
    const expected = [
      {
        key: 'event.buttonGoing',
        label: '✅ Going',
        customId: 'community:rsvp:ev-1:going',
        style: ButtonStyle.Success,
      },
      {
        key: 'event.buttonMaybe',
        label: '❔ Maybe',
        customId: 'community:rsvp:ev-1:maybe',
        style: ButtonStyle.Secondary,
      },
      {
        key: 'event.buttonDeclined',
        label: "❌ Can't go",
        customId: 'community:rsvp:ev-1:declined',
        style: ButtonStyle.Danger,
      },
    ] as const;

    expect(buttons).toHaveLength(expected.length);
    for (const [index, spec] of expected.entries()) {
      const english = realT(spec.key);
      expect(english).toBe(spec.label);
      expect(english).not.toBe(spec.key);
      expect(buttons[index]?.label).toBe(english);
      expect(buttons[index]?.label).not.toBe(spec.key);
      expect(buttons[index]?.custom_id).toBe(spec.customId);
      expect(buttons[index]?.style).toBe(spec.style);
    }
  });

  it('returns no buttons once the event is cancelled', () => {
    expect(buildEventComponents('ev-1', realT, true)).toEqual([]);
  });
});

function pollOptions(count: number): PollOption[] {
  return Array.from({ length: count }, (_, i) =>
    option({ id: `opt-${i + 1}`, label: `Choice ${i + 1}`, position: i }),
  );
}

type SelectJson = {
  placeholder?: string;
  custom_id?: string;
  options?: { label?: string; value?: string }[];
};

describe('buildPollComponents', () => {
  const stubT = (key: string) => `T:${key}`;

  it('translates the select placeholder when there are more than five options', () => {
    const options = pollOptions(6);
    const rows = buildPollComponents(stubT, 'poll-1', options, false);
    const select = rows[0]?.components[0]?.toJSON() as SelectJson;

    expect(rows).toHaveLength(1);
    expect(select.placeholder).toBe('T:poll.selectPlaceholder');
    expect(select.custom_id).toBe('community:vote-select:poll-1');
    expect(select.options?.map((opt) => [opt.label, opt.value])).toEqual(
      options.map((opt, i) => [`${i + 1}. ${opt.label}`, opt.id]),
    );
  });

  it('keeps the English placeholder byte-identical', () => {
    const rows = buildPollComponents(realT, 'poll-1', pollOptions(6), false);
    const select = rows[0]?.components[0]?.toJSON() as SelectJson;

    expect(realT('poll.selectPlaceholder')).toBe('Choose an option to vote');
    expect(select.placeholder).toBe('Choose an option to vote');
  });

  it('returns a button row when there are five or fewer options', () => {
    const options = pollOptions(5);
    const rows = buildPollComponents(stubT, 'poll-1', options, false);
    const buttons = buttonsOf(rows);

    expect(rows).toHaveLength(1);
    expect(buttons).toHaveLength(5);
    expect(buttons.map((button) => button.custom_id)).toEqual(
      options.map((opt) => `community:vote:poll-1:${opt.id}`),
    );
    expect(buttons.map((button) => button.label)).toEqual(options.map((opt, i) => `${i + 1}. ${opt.label}`));
    expect(buttons.every((button) => button.style === ButtonStyle.Primary)).toBe(true);
  });

  it('returns no components once the poll is closed', () => {
    expect(buildPollComponents(stubT, 'poll-1', pollOptions(6), true)).toEqual([]);
    expect(buildPollComponents(stubT, 'poll-1', pollOptions(2), true)).toEqual([]);
  });
});
