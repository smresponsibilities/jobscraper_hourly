// src/outreach/personalized-hook-composer.ts

export interface HookInput {
  company: string;
  roleTitle: string;
  personName?: string;
  personRole?: string;
  discoveryStep?: string;
}

export function composeTechnicalOpenerHook(input: HookInput): string {
  const firstName = input.personName?.trim() ? input.personName.trim().split(/\s+/)[0] : '';
  const greeting =
    firstName && !/^(unknown|team|hiring|talent|there)$/i.test(firstName)
      ? `Hi ${firstName},`
      : `Hi ${input.company} Engineering Team,`;

  const rawRole = input.personRole?.trim() || '';
  const artifactMatch =
    rawRole.match(/\(([^)]+)\)/)?.[1]?.trim() ||
    rawRole.match(/(?:maintaining|maintains|maintainer\s+of|contributor\s+to|commits?\s+on|working\s+on|repo:|pkg:|package:)\s+([@a-z0-9_./-]+)/i)?.[1]?.trim() ||
    (rawRole && !/^(engineer|developer|lead|team|contributor|head|director|manager|founder|co-founder)/i.test(rawRole)
      ? rawRole
      : undefined);

  const isNpm =
    input.discoveryStep === 'inversion1_npm_maintainer_registry' ||
    input.discoveryStep === 'mode2_npm_maintainer' ||
    /npm/i.test(input.discoveryStep || '') ||
    /npm|package|pkg|maintain/i.test(rawRole);

  const isGit =
    input.discoveryStep === 'inversion2_git_patch_header' ||
    input.discoveryStep === 'github_org_events' ||
    input.discoveryStep === 'mode2_git_patch' ||
    /git/i.test(input.discoveryStep || '') ||
    /github|repo|commit|patch/i.test(rawRole);

  if (isNpm && artifactMatch) {
    return `${greeting}\n\nI came across your work maintaining the ${artifactMatch} package while researching ${input.company}'s engineering stack, and wanted to reach out after applying for the ${input.roleTitle} role.`;
  }
  if (isGit && artifactMatch) {
    return `${greeting}\n\nI saw your recent engineering contributions to ${artifactMatch} on GitHub and wanted to connect directly after applying for the ${input.roleTitle} position at ${input.company}.`;
  }
  return `${greeting}\n\nI recently submitted my application for the ${input.roleTitle} role at ${input.company} and wanted to share a quick overview of my production engineering work.`;
}

function clampSubject(raw: string, maxLen = 62): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 24 ? cut.slice(0, lastSpace) : cut).replace(/[\s—,-]+$/, '') + '…';
}

export function composeDay5FollowUpWithNewProof(input: HookInput): { subject: string; body: string } {
  const firstName = input.personName?.trim() ? input.personName.trim().split(/\s+/)[0] : '';
  const hi = firstName && !/^(unknown|team|hiring|talent|there)$/i.test(firstName) ? `Hi ${firstName},` : `Hi ${input.company} team,`;
  return {
    subject: clampSubject(`Re: ${input.roleTitle} at ${input.company}`),
    body:
      `${hi}\n\n` +
      `Quick follow-up on my ${input.roleTitle} application. Beyond my 1-year Morgan Stanley apprenticeship (Kafka, PySpark, Azure Snowflake, 5M+ events reconciled with zero row loss), ` +
      `I shipped QuizDeck (WebSocket engine, 500 concurrent users at 31 ms latency) and Chaincode (15+ REST APIs, 3rd/200+ HackIndia) at https://shivammahajan.com/projects/.\n\n` +
      `Based in Bengaluru, available immediately. Open to a brief look at my resume?\n\n` +
      `Best,\nShivam Mahajan`,
  };
}

export function composeTouch2ThreadNudge(input: HookInput): { subject: string; body: string } {
  const firstName = input.personName?.trim() ? input.personName.trim().split(/\s+/)[0] : '';
  const hi = firstName && !/^(unknown|team|hiring|talent|there)$/i.test(firstName) ? `Hi ${firstName},` : `Hi ${input.company} team,`;
  return {
    subject: clampSubject(`Re: ${input.roleTitle} at ${input.company}`),
    body:
      `${hi} bumping this briefly in case it got buried. Are you still hiring for the ${input.roleTitle} role this month? Happy to share a 1-page summary or code sample.\n\n` +
      `Best,\nShivam Mahajan`,
  };
}

export function composeTouch4Breakup(input: HookInput): { subject: string; body: string } {
  const firstName = input.personName?.trim() ? input.personName.trim().split(/\s+/)[0] : '';
  const hi = firstName && !/^(unknown|team|hiring|talent|there)$/i.test(firstName) ? `Hi ${firstName},` : `Hi ${input.company} team,`;
  return {
    subject: clampSubject(`Closing the loop — ${input.roleTitle}`),
    body:
      `${hi} I will assume timing is not right for the ${input.roleTitle} role and close the loop here. If a backend, data, or AI systems opening comes up in Bengaluru, feel free to reply anytime.\n\n` +
      `Best,\nShivam Mahajan`,
  };
}
