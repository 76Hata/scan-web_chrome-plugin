import { describe, expect, it } from 'vitest';

import { targetFailureReason } from '@/features/scrollCapture/failureReason';

describe('targetFailureReason', () => {
  it.each([
    'invalid_binding',
    'target_changed',
    'target_closed',
    'target_not_active',
    'agent_unavailable',
  ])('records the code %s as it is', (code) => {
    expect(targetFailureReason(new Error(code), 'capture_setup_failed')).toBe(code);
  });

  it.each([
    'No tab with id: 5.',
    'Cannot access contents of url "https://example.com/c/abc". Extension manifest must request permission to access this host.',
    'Frame with ID 0 was removed.',
    '対象の領域を選び直してください。',
    'preview.fetchFailed',
    'selected_region_unavailable',
    '',
  ])('records the fallback for other messages (%s)', (message) => {
    expect(targetFailureReason(new Error(message), 'preview_unavailable')).toBe(
      'preview_unavailable',
    );
  });

  it.each([['target_changed'], [undefined], [null], [{ message: 'target_changed' }]])(
    'records the fallback for values that are not errors (%o)',
    (value) => {
      expect(targetFailureReason(value, 'capture_setup_failed')).toBe('capture_setup_failed');
    },
  );
});
