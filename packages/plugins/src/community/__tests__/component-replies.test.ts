import { describe, expect, it, vi } from 'vitest';
import {
  errorEmbed,
  successEmbed,
  registerPluginLocales,
  type ComponentContext,
  type ComponentHandler,
} from '../../sdk';
import { createTestContext, type PrismaStubOverrides } from '../../sdk/testing';
import en from '../locales/en.json';
import { eventComponents } from '../components/event';
import { giveawayComponents } from '../components/giveaway';
import { pollComponents } from '../components/poll';
import { suggestionComponents } from '../components/suggestion';

/** Real community catalog translator, same registration `community/index.ts` performs at load. */
const communityT = registerPluginLocales('community', { en });

interface TCall {
  key: string;
  vars?: Record<string, string | number>;
}

interface ReplyPayload {
  ephemeral?: boolean;
  embeds: { data: { description?: string | null } }[];
}

function component(list: ComponentHandler[], action: string): ComponentHandler {
  const found = list.find((handler) => handler.action === action);
  if (!found) throw new Error(`missing component handler ${action}`);
  return found;
}

const voteButton = component(pollComponents, 'vote');
const voteSelect = component(pollComponents, 'vote-select');
const rsvpButton = component(eventComponents, 'rsvp');
const enterButton = component(giveawayComponents, 'gw-enter');
const suggestionVote = component(suggestionComponents, 'sugg-vote');

const USER_ID = 'user-1';
const OLD_ACCOUNT = new Date('2010-01-01T00:00:00.000Z');
const FUTURE = new Date(Date.now() + 60 * 60 * 1000);
const PAST = new Date(Date.now() - 60 * 1000);

function guildMember(roleIds: string[] = [], createdAt = OLD_ACCOUNT) {
  return {
    id: USER_ID,
    roles: { cache: new Map(roleIds.map((id) => [id, { id }])) },
    user: { createdAt },
  };
}

function giveawayRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'gw-1',
    guildId: 'g1',
    ended: false,
    requiredRoleIds: [] as string[],
    minAccountAgeDays: null as number | null,
    minLevel: null as number | null,
    winnerCount: 1,
    winnerIds: [] as string[],
    endsAt: new Date('2027-01-01T00:00:00.000Z'),
    prize: 'Nitro',
    hostId: 'host-1',
    ...overrides,
  };
}

async function run(
  handler: ComponentHandler,
  options: {
    args: string[];
    prismaOverrides?: PrismaStubOverrides;
    values?: string[];
    member?: ReturnType<typeof guildMember>;
    message?: { edit: ReturnType<typeof vi.fn> };
  },
): Promise<{ calls: TCall[]; payload: ReplyPayload | undefined }> {
  const calls: TCall[] = [];
  const t: ComponentContext['t'] = (key, vars) => {
    calls.push(vars === undefined ? { key } : { key, vars });
    return key;
  };
  const reply = vi.fn(async (_payload: ReplyPayload) => undefined);
  const { ctx } = createTestContext({ prismaOverrides: options.prismaOverrides });
  const interaction: Record<string, unknown> = {
    user: { id: USER_ID },
    reply,
  };
  if (options.values) interaction.values = options.values;
  if (options.member) interaction.member = options.member;
  if (options.message) interaction.message = options.message;

  await handler.handler({
    interaction,
    ctx,
    guildId: 'g1',
    staffLevel: 'member',
    locale: 'en-US',
    t,
    config: async <T>() => ({}) as T,
    args: options.args,
  } as unknown as ComponentContext);

  return { calls, payload: reply.mock.calls[0]?.[0] as ReplyPayload | undefined };
}

function expectErrorKey(result: { calls: TCall[]; payload: ReplyPayload | undefined }, key: string): void {
  expect(result.payload?.ephemeral).toBe(true);
  expect(result.payload?.embeds[0]?.data.description).toBe(errorEmbed(key).data.description);
  expect(result.calls).toEqual([{ key }]);
}

describe('poll vote handlers', () => {
  const openPoll = {
    poll: { findUnique: () => Promise.resolve({ id: 'poll-1', closed: false, multiSelect: false }) },
  };

  it('rejects a vote button that is missing its poll id', async () => {
    expectErrorKey(await run(voteButton, { args: [] }), 'poll.malformedButton');
  });

  it('rejects a vote button that is missing its option id', async () => {
    expectErrorKey(await run(voteButton, { args: ['poll-1'] }), 'poll.malformedButton');
  });

  it('rejects a vote on a poll that is gone', async () => {
    expectErrorKey(await run(voteButton, { args: ['poll-1', 'opt-1'] }), 'poll.notAccepting');
  });

  it('rejects a vote on a closed poll', async () => {
    expectErrorKey(
      await run(voteButton, {
        args: ['poll-1', 'opt-1'],
        prismaOverrides: {
          poll: { findUnique: () => Promise.resolve({ id: 'poll-1', closed: true }) },
        },
      }),
      'poll.notAccepting',
    );
  });

  it('rejects a vote for an option that is gone', async () => {
    expectErrorKey(
      await run(voteButton, {
        args: ['poll-1', 'opt-1'],
        prismaOverrides: {
          ...openPoll,
          pollOption: { findUnique: () => Promise.resolve(null) },
        },
      }),
      'poll.optionGone',
    );
  });

  it('rejects a vote for an option that belongs to another poll', async () => {
    expectErrorKey(
      await run(voteButton, {
        args: ['poll-1', 'opt-1'],
        prismaOverrides: {
          ...openPoll,
          pollOption: { findUnique: () => Promise.resolve({ id: 'opt-1', pollId: 'other-poll' }) },
        },
      }),
      'poll.optionGone',
    );
  });

  it('rejects a vote menu that is missing its poll id', async () => {
    expectErrorKey(await run(voteSelect, { args: [], values: ['opt-1'] }), 'poll.malformedMenu');
  });

  it('rejects a vote menu with no selected option', async () => {
    expectErrorKey(await run(voteSelect, { args: ['poll-1'], values: [] }), 'poll.malformedMenu');
  });

  it('rejects a menu vote on a closed poll', async () => {
    expectErrorKey(
      await run(voteSelect, {
        args: ['poll-1'],
        values: ['opt-1'],
        prismaOverrides: {
          poll: { findUnique: () => Promise.resolve({ id: 'poll-1', closed: true }) },
        },
      }),
      'poll.notAccepting',
    );
  });

  it('rejects a menu vote for an option that is gone', async () => {
    expectErrorKey(
      await run(voteSelect, {
        args: ['poll-1'],
        values: ['opt-1'],
        prismaOverrides: {
          ...openPoll,
          pollOption: { findUnique: () => Promise.resolve(null) },
        },
      }),
      'poll.optionGone',
    );
  });
});

describe('event RSVP handler', () => {
  it('rejects an RSVP button that is missing its event id', async () => {
    expectErrorKey(await run(rsvpButton, { args: [] }), 'event.malformedButton');
  });

  it('rejects an RSVP button with an unknown status', async () => {
    expectErrorKey(await run(rsvpButton, { args: ['evt-1', 'nope'] }), 'event.malformedButton');
  });

  it('rejects an RSVP for an event that is gone', async () => {
    expectErrorKey(await run(rsvpButton, { args: ['evt-1', 'going'] }), 'event.noLongerExists');
  });

  it('rejects an RSVP after the event has started', async () => {
    expectErrorKey(
      await run(rsvpButton, {
        args: ['evt-1', 'going'],
        prismaOverrides: {
          communityEvent: { findUnique: () => Promise.resolve({ id: 'evt-1', startsAt: PAST }) },
        },
      }),
      'event.alreadyStarted',
    );
  });

  it.each([
    ['going', 'event.rsvpGoing'],
    ['maybe', 'event.rsvpMaybe'],
    ['declined', 'event.rsvpDeclined'],
  ] as const)('records %s with the status catalog key', async (arg, statusKey) => {
    const result = await run(rsvpButton, {
      args: ['evt-1', arg],
      prismaOverrides: {
        communityEvent: {
          findUnique: () =>
            Promise.resolve({ id: 'evt-1', startsAt: FUTURE, messageId: null, channelId: null }),
        },
      },
    });
    expect(result.payload?.ephemeral).toBe(true);
    expect(result.payload?.embeds[0]?.data.description).toBe(
      successEmbed('event.rsvpRecorded').data.description,
    );
    expect(result.calls).toEqual([
      { key: statusKey },
      { key: 'event.rsvpRecorded', vars: { status: statusKey } },
    ]);
  });
});

describe('giveaway enter handler', () => {
  const member = guildMember();

  function withGiveaway(row: Record<string, unknown>, extra: PrismaStubOverrides = {}): PrismaStubOverrides {
    return {
      giveaway: { findUnique: () => Promise.resolve(row) },
      ...extra,
    };
  }

  it('rejects a giveaway button that is missing its id', async () => {
    expectErrorKey(await run(enterButton, { args: [] }), 'giveaway.malformedButton');
  });

  it('rejects an entry for a giveaway that is gone', async () => {
    expectErrorKey(await run(enterButton, { args: ['gw-1'], member }), 'giveaway.noLongerExists');
  });

  it('rejects an entry after the giveaway has ended', async () => {
    expectErrorKey(
      await run(enterButton, {
        args: ['gw-1'],
        member,
        prismaOverrides: withGiveaway(giveawayRow({ ended: true })),
      }),
      'giveaway.reasonEnded',
    );
  });

  it('rejects an entry when the member is missing the required role', async () => {
    expectErrorKey(
      await run(enterButton, {
        args: ['gw-1'],
        member,
        prismaOverrides: withGiveaway(giveawayRow({ requiredRoleIds: ['role-needed'] })),
      }),
      'giveaway.reasonMissingRole',
    );
  });

  it('rejects an entry when the Discord account is too new', async () => {
    expectErrorKey(
      await run(enterButton, {
        args: ['gw-1'],
        member: guildMember([], new Date()),
        prismaOverrides: withGiveaway(giveawayRow({ minAccountAgeDays: 30 })),
      }),
      'giveaway.reasonAccountTooNew',
    );
  });

  it('rejects an entry when the member is below the minimum level', async () => {
    expectErrorKey(
      await run(enterButton, {
        args: ['gw-1'],
        member,
        prismaOverrides: withGiveaway(giveawayRow({ minLevel: 5 }), {
          levelProfile: { findUnique: () => Promise.resolve({ level: 1 }) },
        }),
      }),
      'giveaway.reasonBelowMinLevel',
    );
  });

  it('confirms a new entry with the luck catalog key', async () => {
    const edit = vi.fn(async () => undefined);
    const result = await run(enterButton, {
      args: ['gw-1'],
      member,
      message: { edit },
      prismaOverrides: withGiveaway(giveawayRow()),
    });
    expect(result.payload?.ephemeral).toBe(true);
    expect(result.payload?.embeds[0]?.data.description).toBe(
      successEmbed('giveaway.entered').data.description,
    );
    expect(result.calls[0]).toEqual({ key: 'giveaway.entered' });
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('confirms leaving with the left catalog key', async () => {
    const edit = vi.fn(async () => undefined);
    const result = await run(enterButton, {
      args: ['gw-1'],
      member,
      message: { edit },
      prismaOverrides: withGiveaway(giveawayRow(), {
        giveawayEntry: { findUnique: () => Promise.resolve({ id: 'entry-1' }) },
      }),
    });
    expect(result.payload?.ephemeral).toBe(true);
    expect(result.payload?.embeds[0]?.data.description).toBe(successEmbed('giveaway.left').data.description);
    expect(result.calls[0]).toEqual({ key: 'giveaway.left' });
    expect(edit).toHaveBeenCalledTimes(1);
  });
});

describe('suggestion vote handler', () => {
  it('rejects a vote button that is missing its suggestion id', async () => {
    expectErrorKey(await run(suggestionVote, { args: [] }), 'suggestions.malformedButton');
  });

  it('rejects a vote button with a direction other than up or down', async () => {
    expectErrorKey(await run(suggestionVote, { args: ['sug-1', 'side'] }), 'suggestions.malformedButton');
  });

  it('rejects a vote on a suggestion that is gone', async () => {
    expectErrorKey(await run(suggestionVote, { args: ['sug-1', 'up'] }), 'suggestions.noLongerExists');
  });

  it('rejects a vote on a suggestion that was deleted', async () => {
    expectErrorKey(
      await run(suggestionVote, {
        args: ['sug-1', 'down'],
        prismaOverrides: {
          suggestion: {
            findUnique: () =>
              Promise.resolve({ id: 'sug-1', deletedAt: new Date('2020-01-01T00:00:00.000Z') }),
          },
        },
      }),
      'suggestions.noLongerExists',
    );
  });
});

describe('community catalog English for component replies', () => {
  const english: Record<string, string> = {
    'poll.malformedButton': 'Malformed vote button.',
    'poll.malformedMenu': 'Malformed vote menu.',
    'poll.notAccepting': 'This poll is no longer accepting votes.',
    'poll.optionGone': 'That option no longer exists.',
    'event.malformedButton': 'Malformed RSVP button.',
    'event.noLongerExists': 'This event no longer exists.',
    'event.alreadyStarted': 'This event has already started.',
    'event.rsvpRecorded': 'RSVP recorded: **{status}**.',
    'event.rsvpGoing': 'Going',
    'event.rsvpMaybe': 'Maybe',
    'event.rsvpDeclined': "Can't go",
    'giveaway.malformedButton': 'Malformed giveaway button.',
    'giveaway.noLongerExists': 'This giveaway no longer exists.',
    'giveaway.reasonEnded': 'This giveaway has already ended.',
    'giveaway.reasonMissingRole': 'You need a specific role to enter this giveaway.',
    'giveaway.reasonAccountTooNew': 'Your Discord account is too new to enter this giveaway.',
    'giveaway.reasonBelowMinLevel': 'You need a higher level to enter this giveaway.',
    'giveaway.left': 'You left this giveaway.',
    'giveaway.entered': 'You entered this giveaway. Good luck! 🍀',
    'suggestions.malformedButton': 'Malformed vote button.',
    'suggestions.noLongerExists': 'This suggestion no longer exists.',
  };

  it('resolves every new key to the original English string', () => {
    for (const [key, value] of Object.entries(english)) {
      expect(communityT(key)).toBe(value);
    }
  });

  it('resolves each RSVP line with the status label inside the bold markers', () => {
    const lines = [
      ['event.rsvpGoing', 'RSVP recorded: **Going**.'],
      ['event.rsvpMaybe', 'RSVP recorded: **Maybe**.'],
      ['event.rsvpDeclined', "RSVP recorded: **Can't go**."],
    ] as const;
    for (const [statusKey, line] of lines) {
      expect(communityT('event.rsvpRecorded', { status: communityT(statusKey) })).toBe(line);
    }
  });
});
