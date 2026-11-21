# Evidence-led bottleneck priorities

## References checked

- [Playwright navigation and hydration](https://playwright.dev/docs/navigations):
  an enabled button can receive a click before the application attaches listeners.
  Confirm application state changes; a DOM click event is not authentication proof.
- [Playwright authentication](https://playwright.dev/docs/auth): reuse authenticated
  state, including cookies and local storage. Existing session-pool code already
  restores these; do not replace it without a failing state-reuse case.
- [Playwright input actions](https://playwright.dev/docs/input): `selectOption`
  applies to native selects. Custom dropdowns require their actual option controls.
  The recorded FIS failures say “Required answer is missing,” so first repair
  answer routing rather than rewriting dropdown clicks.

## Current evidence and next actions

1. FIS canary filled 53 fields. Three recorded failures have existing profile facts:
   former employment, relatives at employer, and current salary. AP-14 routes the
   exact wording through existing scoped history/declaration/currency checks.
   Pass focused tests, then run this one case with submission disabled. If it
   reaches review, stop this case. If validation persists, inspect exact remaining
   controls and errors before another edit.
2. A second canary filled 13 fields and reached submission review. Retain this
   behavior; it is a control case, not a reason for another framework change.
3. Preserve postal facts. A US five-digit constraint cannot authorize truncating
   an Indian PIN. AP-13 fixes this in all three validation-healing paths.
4. Workday verification retry windows must retain the original pending request
   timestamp. AP-12 has a real matching-mail reproduction and focused fixtures.
   Check actual post-activation state before permitting another credential action.
5. Most recent live timeouts have zero fields. Longer form budgets do not fix
   missing forms, authentication gates, closed jobs or maintenance responses.
   Keep one lane; inspect one safe representative per inventory cause.

## Stop rules

Do not resubmit uncertain applications, invent missing facts, relax mail identity
checks, globally increase timeouts, or repeat identical failed canaries. Permit
another run only after a concrete fix or changed external condition. Record ready,
closed/ineligible, missing-fact, external-blocker and code-failure outcomes separately.
