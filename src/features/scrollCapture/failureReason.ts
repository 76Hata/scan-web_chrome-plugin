/**
 * Codes the extension page throws while it binds to the selected target and prepares the
 * capture. The diagnostic JSON records them as the failure reason. Other errors (browser
 * messages) are recorded as the caller's generic reason, since their text may name the page.
 */
const TARGET_FAILURES = new Set([
  'invalid_binding',
  'target_changed',
  'target_closed',
  'target_not_active',
  'agent_unavailable',
]);

export function targetFailureReason(error: unknown, fallback: string): string {
  return error instanceof Error && TARGET_FAILURES.has(error.message) ? error.message : fallback;
}
