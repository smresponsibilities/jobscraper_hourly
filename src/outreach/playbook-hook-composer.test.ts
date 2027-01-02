import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composePersonaOutreachEmail } from './playbook-hook-composer.js';
import { buildMultiTouchFollowUpDraft, composeTechnicalOpenerHook } from './follow-up-sequencer.js';
import { isSafeOutreachEmailSyntax } from '../../scripts/sync-applied-to-outreach.js';
test('drafts claim an application only when receipt verification is supplied', () => {
  const params = { recipientName: 'Fixture', recipientRole: 'ENGINEERING_LEAD' as const, companyName: 'Example', jobTitle: 'Engineer', ossSignal: { repoOrPkgName: 'example/repo', techStack: 'TypeScript' } };
  const draft = composePersonaOutreachEmail(params);
  assert.match(draft.bodyText, /interested/);
  assert.doesNotMatch(draft.bodyText, /I applied/);
  assert.match(draft.bodyText, /example\/repo/);
  assert.equal(draft.citedPortfolioUrl, 'https://shivammahajan.com/projects/');
  assert.match(composePersonaOutreachEmail({ ...params, applicationReceiptVerified: true }).bodyText, /I applied/);
  assert.doesNotMatch(composePersonaOutreachEmail({ ...params, recipientRole: 'RECRUITER' }).bodyText, /sponsorship|2,600/);
});

test('buildMultiTouchFollowUpDraft gates Day 3/8/14 touches, enforces length/accuracy, and honors lifecycle suppression', () => {
  const now = Date.parse('2027-01-02T06:00:00Z');
  const lead = { company: 'Acme', roleTitle: 'Backend Engineer', domain: 'acme.dev' };
  const dayAgo = new Date(now - 2 * 86_400_000).toISOString();
  const d4 = new Date(now - 4 * 86_400_000).toISOString();
  const d9 = new Date(now - 9 * 86_400_000).toISOString();
  const d15 = new Date(now - 15 * 86_400_000).toISOString();

  assert.equal(buildMultiTouchFollowUpDraft({ ...lead, followUpCount: 0 }, dayAgo, [], now).eligible, false);
  const t2 = buildMultiTouchFollowUpDraft({ ...lead, followUpCount: 0 }, d4, [], now);
  assert.equal(t2.eligible, true);
  assert.equal(t2.touchNumber, 2);
  assert.ok((t2.subject || '').length <= 62, `Subject too long: ${t2.subject}`);
  assert.ok(String(t2.body || '').split(/\s+/).filter(Boolean).length <= 110);

  const t1 = composeTechnicalOpenerHook(lead);
  assert.ok(t1.includes('Backend Engineer') && t1.includes('Acme'));
  assert.doesNotMatch(t1, /2,600\+|Currently a Technology Apprentice/);

  const t3 = buildMultiTouchFollowUpDraft({ ...lead, followUpCount: 1 }, d9, [], now);
  assert.equal(t3.eligible, true);
  assert.equal(t3.touchNumber, 3);
  assert.ok((t3.subject || '').length <= 62);
  assert.ok(String(t3.body || '').split(/\s+/).filter(Boolean).length <= 110);
  assert.match(t3.body || '', /QuizDeck|5M\+/);

  const t2Long = buildMultiTouchFollowUpDraft({ company: 'netbrain', roleTitle: 'Network Development Engineer, Platform Development', domain: 'netbrain.com', followUpCount: 0 }, d4, [], now);
  assert.ok((t2Long.subject || '').length <= 62, `Long subject exceeded 62 chars: ${t2Long.subject}`);

  const t4 = buildMultiTouchFollowUpDraft({ ...lead, followUpCount: 2 }, d15, [], now);
  assert.equal(t4.eligible, true);
  assert.equal(t4.touchNumber, 4);
  assert.ok((t4.subject || '').length <= 62);
  assert.ok(String(t4.body || '').split(/\s+/).filter(Boolean).length <= 110);

  assert.equal(buildMultiTouchFollowUpDraft({ ...lead, followUpCount: 3 }, d15, [], now).eligible, false);
  const suppressed = buildMultiTouchFollowUpDraft(
    { ...lead, followUpCount: 0 },
    d4,
    [{ id: 'ev1', stage: 'INTERVIEW_OR_OA_INVITE', company: 'Acme', fromDomain: 'acme.dev', subject: 'Interview Invite', receivedAt: new Date(now).toISOString() } as any],
    now
  );
  assert.equal(suppressed.eligible, false);
  assert.equal(isSafeOutreachEmailSyntax('u003ecareers@mitsogo.com'), false);
  assert.equal(isSafeOutreachEmailSyntax('careers@mitsogo.com'), true);
});
