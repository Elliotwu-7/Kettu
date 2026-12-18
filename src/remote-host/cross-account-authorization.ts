/**
 * Test-first contract seam for cross-account device authorization.
 *
 * The build step replaces this seam with the remote host's real authorization flow. Keeping the
 * return shape here makes the tests load before the implementation exists and gives failures a
 * stable reason instead of failing on a missing import.
 */

export type CrossAccountScenario = string

export interface CrossAccountScenarioResult {
  scenario: CrossAccountScenario
  status: 'unsupported'
  reason: 'cross_account_authorization_not_implemented'
}

export function runCrossAccountScenario(
  scenario: CrossAccountScenario,
): CrossAccountScenarioResult {
  return {
    scenario,
    status: 'unsupported',
    reason: 'cross_account_authorization_not_implemented',
  }
}
