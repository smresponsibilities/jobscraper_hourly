# AP-14: Route known Workday questionnaire facts

The FIS canary filled 53 fields but records three required-answer failures:
current/former employment or contracting, relatives currently working for FIS,
and current or most recent salary. All three facts exist in the candidate profile.
The wording does not reach the existing fact mappings.

Route prior employment through the existing complete-history/employer matcher,
and the other prompts through relativesAtCompany and currentSalary. Preserve
missing-fact review and affirmative facts; never default relationships or
employment to No. Verify the recorded wording with complete history, affirmative
facts, zero salary and missing facts.
