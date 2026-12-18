/**
 * Test-first contract seam for same-platform account fallback.
 *
 * The build step replaces this seam with the session manager integration. The explicit stub keeps
 * the contract tests runnable before implementation and makes their initial failure meaningful.
 */

export type AccountFallbackScenario = string

export interface AccountFallbackScenarioResult {
  scenario: AccountFallbackScenario
  status: 'unsupported'
  reason: 'account_fallback_not_implemented'
}

export function runAccountFallbackScenario(
  scenario: AccountFallbackScenario,
): AccountFallbackScenarioResult {
  return {
    scenario,
    status: 'unsupported',
    reason: 'account_fallback_not_implemented',
  }
}
