import type { z } from 'zod';
import type { scamLinksConfigSchema } from '../../schemas';
import { DEFAULT_SCAM_DOMAINS, DEFAULT_SCAM_KEYWORD_PATTERNS, hostnameMatchesDomain } from '../scam-list';
import { extractAllHostnames, linkSources } from '../link-extract';
import { NO_MATCH, type MessageEvaluator } from '../types';

type Config = z.infer<typeof scamLinksConfigSchema>;

/** Flags known scam/phishing domains and common bait phrases ("free nitro", "steam gift", homoglyph discord domains). Looks at the message text and its embeds. Requires the Message Content intent. */
export const evaluateScamLinks: MessageEvaluator<Config> = async ({ message }, config) => {
  const domainList = config.useBuiltInList
    ? [...DEFAULT_SCAM_DOMAINS, ...config.blockedDomains]
    : config.blockedDomains;

  if (domainList.length > 0) {
    // Every listed host is collected, not just the first: the caller decides which of them are trusted, and one
    // trusted host must not hide another that is not. `matchedDomain` stays the first, as before.
    const hits: { hostname: string; listedAs: string }[] = [];
    for (const hostname of extractAllHostnames(message)) {
      const listedAs = domainList.find((domain) => hostnameMatchesDomain(hostname, domain));
      if (listedAs) hits.push({ hostname, listedAs });
    }
    const first = hits[0];
    if (first) {
      return {
        matched: true,
        reason: `Message links to a known scam/phishing domain (${first.hostname}).`,
        evidence: {
          matchedDomain: first.hostname,
          listedAs: first.listedAs,
          matchedDomains: hits.map((hit) => hit.hostname).join('\n'),
        },
      };
    }
  }

  if (config.useBuiltInList) {
    const sources = linkSources(message);
    for (const pattern of DEFAULT_SCAM_KEYWORD_PATTERNS) {
      if (sources.some((text) => pattern.test(text))) {
        return {
          matched: true,
          reason: 'Message matches a known scam bait phrase (e.g. "free nitro", "steam gift").',
          evidence: { matchedKeywordPattern: pattern.source },
        };
      }
    }
  }

  return NO_MATCH;
};
