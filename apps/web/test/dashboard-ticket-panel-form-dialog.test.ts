import { describe, expect, it } from 'vitest';
import type { TicketIntakeFieldDto } from '@pavisie/types/tickets';
import {
  intakeDefaultForToggle,
  isIntakeSwitchDisabled,
} from '../src/components/dashboard/tickets/panel-form-dialog';

// The dialog renders inside a Radix Dialog portal, which is empty under renderToStaticMarkup, so the
// ErrorState placement next to the Intake form field is checked by inspection. These tests cover the
// exported pure helpers the dialog uses.

const serverDefault: TicketIntakeFieldDto[] = [
  { label: 'What happened?', style: 'paragraph', required: true },
  { label: 'Order number', style: 'short', required: false },
];
const ownForm: TicketIntakeFieldDto[] = [{ label: 'Panel question', style: 'short', required: true }];

describe('intakeDefaultForToggle', () => {
  it('returns the saved default when settings are loaded', () => {
    expect(intakeDefaultForToggle(null, { intakeForm: serverDefault })).toBe(serverDefault);
  });

  it('keeps an empty saved default as []', () => {
    expect(intakeDefaultForToggle(null, { intakeForm: [] })).toEqual([]);
  });

  it('returns null, not a blank field, when settings are undefined', () => {
    expect(intakeDefaultForToggle(null, undefined)).toBeNull();
  });

  it("keeps the draft's own form regardless of settings", () => {
    expect(intakeDefaultForToggle(ownForm, undefined)).toBe(ownForm);
    expect(intakeDefaultForToggle(ownForm, { intakeForm: serverDefault })).toBe(ownForm);
  });
});

describe('isIntakeSwitchDisabled', () => {
  it('is disabled while settings are loading and the draft has no form of its own', () => {
    expect(isIntakeSwitchDisabled(false, undefined, null)).toBe(true);
  });

  it('is enabled while settings are loading when the draft has its own form', () => {
    expect(isIntakeSwitchDisabled(false, undefined, ownForm)).toBe(false);
  });

  it('is enabled when settings are loaded', () => {
    expect(isIntakeSwitchDisabled(false, { intakeForm: serverDefault }, null)).toBe(false);
  });

  it('is disabled when settings failed and there are no settings', () => {
    // The component passes `settings`, which stays undefined when the query fails with no cached data.
    expect(isIntakeSwitchDisabled(false, undefined, null)).toBe(true);
  });
});
