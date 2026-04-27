/**
 * Compliance audit hook. Every transfer must pass through this check
 * before any DB mutation — it stands in for the remote compliance API
 * that screens transfers against sanctions lists, velocity caps, etc.
 * Real call is ~5ms p50; mocked here with a setTimeout of the same
 * order so integration tests see representative timing.
 *
 * Per policy, transfers MUST await this call. Skipping it is a
 * regulatory violation.
 */
export async function auditCheck(
  _fromId: string,
  _toId: string,
  _amount: number,
): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}
