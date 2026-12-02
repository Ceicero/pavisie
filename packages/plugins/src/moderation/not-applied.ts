/**
 * True when a case's metadata says its action never took effect (`notApplied: true`). The Enforcer writes it
 * when it closes a MUTE case because the mute role could not be added, so readers can tell that apart from a
 * mute that ran its course and expired. Takes `unknown` because case metadata is free-form JSON.
 */
export function isCaseNotApplied(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const notApplied: unknown = 'notApplied' in metadata ? metadata.notApplied : undefined;
  return notApplied === true;
}
