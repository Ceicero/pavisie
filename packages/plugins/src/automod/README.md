# Automod

Configurable automated moderation rules — spam, mentions, invites, scam links, word/regex filters, caps, repeated
characters, attachments, NSFW-channel enforcement, new-account restrictions, and raid detection — with per-rule and
guild-wide dry-run, exemptions, cooldowns, and a false-positive review queue. Plugin id: `automod`. Enabled by
default, with dry-run on by default (SPEC.md §C; ARCHITECTURE.md §7.1).

## What it does

Every enabled rule is evaluated (in priority order) against each new message (and edited messages, for
content-dependent rules) or each new member join. A match can trigger one or more configured actions — warn,
delete, timeout, quarantine, alert staff, or just log ("ignore") — unless the user/role/channel is exempt, the
rule is on cooldown for that user, or dry-run is on (guild-wide or per-rule), in which case the match is only
logged. A message is re-evaluated on edit whenever its text or its embeds may have changed — so a link preview
that unfurls after the message is posted is checked when it arrives, while pins and other updates that change
neither are filtered out — window-backed rules are skipped on that re-check, and
each rule can only act once per message — so one violation never produces two punishments, two alerts, or two
review rows. Every match is
recorded as an `AutomodEvent`, which shows up in `/automod review` and the dashboard's review queue until a
moderator marks it **Confirm violation** or **False positive**.

Raid detection (`RAID_DETECTION`) never bans automatically. Beyond its own per-rule actions, a guild can configure
`raidLockdown` (`none` / `raise-verification` / `quarantine-new-joins`) as an additional guild-wide response to a
detected join burst.

## Rule types

| Type                 | What it checks                                                       | Needs Message Content intent? | Needs Guild Members intent? |
| -------------------- | -------------------------------------------------------------------- | ----------------------------- | --------------------------- |
| `MESSAGE_FREQUENCY`  | Too many messages in a time window                                   | No                            | No                          |
| `DUPLICATE_MESSAGES` | The same message repeated                                            | Yes                           | No                          |
| `MENTION_SPAM`       | Too many mentions in one message                                     | No                            | No                          |
| `INVITE_LINKS`       | Discord invite links not on the allow list                           | Yes                           | No                          |
| `SCAM_LINKS`         | Known scam/phishing domains and bait phrases                         | Yes                           | No                          |
| `REGEX_FILTER`       | A custom regex pattern (validated against catastrophic backtracking) | Yes                           | No                          |
| `WORD_FILTER`        | A configured word/phrase list                                        | Yes                           | No                          |
| `CAPS`               | Excessive uppercase ("shouting")                                     | Yes                           | No                          |
| `REPEATED_CHARS`     | A character repeated many times in a row                             | Yes                           | No                          |
| `ATTACHMENTS`        | Blocked file extensions / too many attachments                       | Yes                           | No                          |
| `NSFW_ENFORCEMENT`   | Keywords outside an NSFW-marked channel                              | No\*                          | No                          |
| `ACCOUNT_AGE`        | New accounts under a minimum age, on join                            | No                            | Yes                         |
| `RAID_DETECTION`     | A burst of joins within a time window                                | No                            | Yes                         |

Thresholds come in two flavours, and each rule's field label and match reason says which one it is:
`MESSAGE_FREQUENCY` and `ATTACHMENTS`' max-attachments are allowances ("Max … allowed" — they flag _above_ the
number), while `MENTION_SPAM`, `DUPLICATE_MESSAGES`, `CAPS`, `REPEATED_CHARS` and `RAID_DETECTION` are trigger
points ("… to flag" — they flag _at_ the number or more). The convention is written down once, in
`engine/types.ts`.

\* `NSFW_ENFORCEMENT` doesn't _require_ the Message Content intent to stay "active", but its keyword matching is a
no-op without it (Discord doesn't deliver message text to the bot otherwise).

`WORD_FILTER` normalizes message text (and each listed word) before matching, so look-alike and obfuscated spellings of a listed word still match; the original message text is what gets logged and shown.
Whole-word rules also match common text variations.

`INVITE_LINKS` and `SCAM_LINKS` also scan the text of a message's embeds, and a message is re-checked when its embeds change (for example when a link preview appears). The `WORD_FILTER` and other rules read the message text only. An update for a message the bot has not cached may arrive without its author, in which case there is nothing to re-check.

A rule whose required privileged intent isn't enabled shows as **inactive: requires `<intent>`** in
`/automod rule list`, `/automod rule view`, `/automod status`, and the dashboard, rather than silently failing.

## Commands

All commands require at least `helper` staff level (or an equivalent Discord permission); `rule create/edit/
delete/toggle/dryrun` and `exempt add/remove` additionally require `moderator`; guild-wide `dryrun` requires
`admin`.

- `/automod rule create <type> <name> <action> [timeout_minutes]` — opens a form for the rule's type-specific settings
- `/automod rule list` — every rule, with status
- `/automod rule view <rule>` — full configuration
- `/automod rule edit <rule>` — opens a prefilled form for the type-specific settings
- `/automod rule delete <rule>` — soft-deletes, with confirmation
- `/automod rule toggle <rule>` — enable/disable
- `/automod rule dryrun <rule> <on|off>` — that one rule's dry-run flag (a rule acts only when this **and** the guild-wide switch are off)
- `/automod rule test <rule> <text>` — dry-runs the rule's evaluator against sample text, no action taken
- `/automod exempt add|remove <rule> <kind> [role|channel|user|domain]` — per-rule exemptions
- `/automod exempt list <rule>` — a rule's current exemptions
- `/automod dryrun <on|off>` — guild-wide dry-run switch (admin)
- `/automod review` — pending-event queue with **Confirm violation** / **False positive** buttons
- `/automod status` — dry-run state, rule health, recent activity

## Config keys (`/config set automod.<key>` or the dashboard)

| Key                   | Default        | Notes                                                                   |
| --------------------- | -------------- | ----------------------------------------------------------------------- |
| `dryRun`              | `true`         | Guild-wide; ORed with each rule's own `dryRun` (`/automod rule dryrun`) |
| `alertChannelId`      | `null`         | Where the "alert staff" action and review-queue embeds post             |
| `quarantineRoleId`    | `null`         | Role assigned by the "quarantine" action and raid lockdown              |
| `exemptStaff`         | `true`         | Members at/above `helper` staff level are exempt from every rule        |
| `defaultTimeoutMs`    | `600000` (10m) | Used when a "timeout" action doesn't specify its own duration           |
| `raidLockdown`        | `'none'`       | `none` / `raise-verification` / `quarantine-new-joins`                  |
| `raidLockdownMinutes` | `15`           | Duration of a `quarantine-new-joins` lockdown                           |

## Permissions (why, and fallback if missing)

| Permission                         | Feature                                           | Optional | Fallback                                      |
| ---------------------------------- | ------------------------------------------------- | -------- | --------------------------------------------- |
| View Channel                       | reading messages, posting alerts                  | No       | Rules never fire in that channel              |
| Send Messages                      | alert/review embeds                               | No       | Alerts fail to send; matches are still logged |
| Embed Links                        | alert/review embeds                               | No       | Alerts post as plain text                     |
| Manage Messages                    | the "delete" action                               | Yes      | Matches are logged, not deleted               |
| Timeout Members (Moderate Members) | the "timeout" action                              | Yes      | Matches are logged, not timed out             |
| Manage Roles                       | "quarantine" action + raid-lockdown quarantine    | Yes      | Logged, role not assigned                     |
| Manage Server                      | raising verification level during a raid lockdown | Yes      | That lockdown option is skipped               |

No privileged intent is required for the plugin to load — `MessageContent`/`GuildMembers` unlock the
content/member-dependent rule types above; without them, those specific rules show as inactive.

## Privacy

- A matched rule's excerpt is stored on its `AutomodEvent` only when the guild has enabled
  `GuildConfig.logMessageContent`; otherwise only metadata (rule, user, channel, action) is recorded.
- Content-dependent rules only evaluate message text when the Message Content intent is enabled.
- Regex filters are validated for catastrophic-backtracking risk before they can be saved (`validateUserRegex`),
  and matching always runs against truncated input (`safeTest`).
- Raid detection never bans automatically.
- `AutomodEvent` rows are purged per-guild by an hourly job, honoring `DataRetentionPolicy.automodEventDays`
  (default 90 days).

## Dashboard

`/dashboard/[guildId]/automod` — rule list with type badges and enabled/dry-run switches, a create/edit form
driven by the rule's type, an actions builder, an exemptions editor, a guild-wide dry-run banner, a review-queue
tab, and a settings tab.

## Raid alerts

A `RAID_DETECTION` rule with the "alert staff" action posts **one** alert per raid, not one per joining account
(`raid-alert.ts`):

- The first flagged join posts the alert.
- Later flagged joins only add to a counter. A background job edits the same message with the running count, at
  most once every 5 seconds.
- After 60 seconds with no flagged join, the message gets a final edit marking the raid as ended. A join after
  that starts a new alert.

Every flagged join still gets its own `AutomodEvent`, so `/automod review` and the dashboard list each one. The
raid alert has no Confirm / False positive buttons, because it stands for many events. `ACCOUNT_AGE` still posts
one alert per flagged member.

## Message alerts

Message rules with the "alert staff" action are capped, so a spam wave can't bury the alert channel
(`message-alert.ts`):

- Each rule posts at most **5** normal alerts, with Confirm / False positive buttons, per channel the matches
  happen in, per minute. The minute starts at the first alert.
- Past that, further matches in that channel are counted into **one** summary alert: "+N more", how many members
  were involved, and the channel. A background job edits it with the running count, at most once every 5 seconds.
- After 60 seconds with no further match, the summary gets a final edit marking it as ended.
- Rules and channels are counted separately: two rules matching the same burst each get their own 5 alerts and
  their own summary.

The summary has no review buttons, because it stands for many events, and it never quotes message text, even
when the server has opted in to content logging. Every match still gets its own `AutomodEvent`, so
`/automod review` and the dashboard list each one. If Redis can't be reached to check the cap, the match posts a
normal alert, so an alert is never dropped.

## Performance under a raid

Every message and every join runs the guild's rules, so a raid multiplies whatever one evaluation costs. Three
things keep that cost low:

- **Rules are read once and reused for 2 seconds** (`RULE_CACHE_TTL_MS` in `service.ts`), already parsed. A
  rule change applies to the very next event wherever it was made: `/automod rule ...` and `/automod exempt ...`
  drop the cached copy directly, and a dashboard edit is announced by the API on a Redis channel that the bot
  listens to (`rule-sync.ts`). The 2 seconds is only the worst case, for an announcement lost while the bot's
  Redis subscriber was reconnecting.
- **Each sliding-window check is one Redis round trip** (`RedisWindowStore.pushAndCount` runs as a single
  `MULTI`/`EXEC`), which also makes the count atomic.
- **A word filter is compiled once per rule**, not once per message.

`scripts/bench-automod-raid.ts` reproduces the load: a 50,000-member server taking 400 messages and 150 joins a
second, against real Postgres and Redis with Discord faked in-process. It needs `DATABASE_URL` and `REDIS_URL`
(the same services CI and `docker-compose.yml` start), uses a fixed seed, and removes everything it writes. It refuses a
database or Redis that is not on the local machine unless you pass `--allow-remote`.

```bash
# Load test: latency, backend calls per event, and where handlers wait
pnpm --filter @pavisie/plugins exec tsx scripts/bench-automod-raid.ts

# Twice the load
pnpm --filter @pavisie/plugins exec tsx scripts/bench-automod-raid.ts --msg-rate 800 --join-rate 300

# Behavior check: replays the raid one event at a time and prints a digest of every AutomodEvent written and
# every Discord call made. A performance change must leave this digest unchanged.
pnpm --filter @pavisie/plugins exec tsx scripts/bench-automod-raid.ts --mode verify --seconds 10 --discord-ms 0
```

The report also counts staff alert messages and edits, in total and for the raid rule. Discord's rate limits are not simulated, so the latency of deletes and alerts is a best case. The numbers that
transfer between machines are the backend calls per event; latency and CPU depend on the hardware.
