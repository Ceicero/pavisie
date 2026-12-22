import { describe, expect, it } from 'vitest';
import { TAG_VARIABLES_HELP } from '../src/components/dashboard/community/tags-tab';

describe('TAG_VARIABLES_HELP', () => {
  it('lists {args} alongside the six existing tag variables', () => {
    expect(TAG_VARIABLES_HELP).toContain('{args}');
    for (const variable of ['{user}', '{user.tag}', '{user.id}', '{server}', '{memberCount}', '{mention}']) {
      expect(TAG_VARIABLES_HELP).toContain(variable);
    }
    expect(TAG_VARIABLES_HELP).toContain('{mention} and {args}');
  });

  it('explains that {args} comes from /tag show and is blank on auto-responders', () => {
    expect(TAG_VARIABLES_HELP).toContain('{args} comes from /tag show and is blank on auto-responders.');
  });

  it('keeps the rest of the existing help sentence', () => {
    expect(TAG_VARIABLES_HELP).toContain('Members post a tag with /tag show <name>.');
    expect(TAG_VARIABLES_HELP).toContain(
      'nothing else is ever evaluated, and tags never ping @everyone or roles.',
    );
  });
});
