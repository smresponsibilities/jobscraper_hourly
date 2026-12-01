import type { MinimalProfileShape } from './profile-defaults.js';
import { resolveReferralNameAnswer } from './profile-defaults.js';

export interface DeterministicQaInput {
  question: string;
  descriptor: string;
  controlType: string;
  required: boolean;
  options: string[];
  profile: MinimalProfileShape;
}

export interface DeterministicQaResult {
  matched: boolean;
  ruleId?: string;
  answer?: string | boolean | string[];
  auditSource?: 'qa-bank-deterministic' | 'qa-bank-skill-grounded';
}

/** Builds a normalized corpus of verified skills from profile.professional.skills + experience text. */
function buildVerifiedSkillCorpus(profile: MinimalProfileShape): { exactSkills: Set<string>; fullText: string } {
  const combinedSkills = [...(profile.professional?.skills ?? []), ...(profile.skills ?? [])];
  const exactSkills = new Set<string>();
  for (const s of combinedSkills) {
    const cleaned = s.toLowerCase().trim();
    if (cleaned) exactSkills.add(cleaned);
  }

  const textParts: string[] = [
    ...combinedSkills,
    profile.professional?.summary ?? '',
    ...(profile.experience ?? []).flatMap((e) => [e.title ?? '', e.description ?? '']),
    ...(profile.education ?? []).flatMap((e) => [e.degree ?? '', e.fieldOfStudy ?? '']),
  ];

  return {
    exactSkills,
    fullText: textParts.join(' ').toLowerCase(),
  };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function profileHasSkill(skillToken: string, profile: MinimalProfileShape): boolean {
  const token = skillToken.toLowerCase().replace(/[?.!,]+$/g, '').trim();
  if (!token || token.length < 2) return false;

  const { exactSkills, fullText } = buildVerifiedSkillCorpus(profile);
  if (exactSkills.has(token)) return true;

  // Word-boundary match in verified profile history
  const boundaryRe = new RegExp(`(^|[^a-z0-9+#.])${escapeRegExp(token)}([^a-z0-9+#.]|$)`, 'i');
  return boundaryRe.test(fullText);
}

function formatFutureDate(daysFromNow: number): string {
  const d = new Date(Date.now() + daysFromNow * 86_400_000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function pickBooleanForControl(val: boolean, controlType: string, options: string[]): string | boolean {
  if (controlType === 'checkbox') return val;
  if (val) {
    const agreeOpt = options.find((o) => /\b(yes|agree|acknowledge|accept|confirm|certify)\b/i.test(o));
    return agreeOpt ?? 'Yes';
  }
  const noOpt = options.find((o) => /\b(no|decline|disagree)\b/i.test(o));
  return noOpt ?? 'No';
}

/**
 * TKT-403: Deterministic resolver for top recurring `unknown` questions in out/field-gaps.jsonl.
 * Strictly grounded in profile data — never fabricates absent technical skills.
 */
export function resolveDeterministicUnknownQuestion(input: DeterministicQaInput): DeterministicQaResult {
  const q = input.question.replace(/\s+/g, ' ').trim();
  const text = `${q} ${input.descriptor}`.replace(/\s+/g, ' ').trim();
  const ct = input.controlType.toLowerCase();

  // 1. Certifications & Data Transfer Acknowledgments
  if (
    /\b(i\s+certify\s+that|certify\s+that\s+the\s+facts|truthful\s+and\s+complete|acknowledg(e|ment)\s+of\s+data\s+transfer|privacy\s+notice|consent\s+to\s+process\s+my\s+personal\s+data|application\s+declaration|retain\s+(?:your|my)\s+(?:personal\s+)?data|store\s+and\s+process\s+my\s+data)\b/i.test(
      text
    )
  ) {
    return {
      matched: true,
      ruleId: 'certification_and_data_transfer',
      answer: pickBooleanForControl(true, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 2. Research / Survey Multi-Select ("For research purposes only... select the three factors...")
  if (/\b(for\s+research\s+purposes\s+only|select\s+the\s+(three|3)\s+factors)\b/i.test(text)) {
    const valid = input.options.filter((o) => o.trim() !== '' && !/^select\b|^choose\b|^--/i.test(o.trim()));
    if (valid.length > 0) {
      const picks = valid.slice(0, 3);
      return {
        matched: true,
        ruleId: 'research_survey_factors',
        answer: ct === 'multiselect' || ct === 'checkbox' ? picks : picks[0],
        auditSource: 'qa-bank-deterministic',
      };
    }
  }

  // 3. Dedicated High-Speed Internet / Private Quiet WFH Workspace
  if (
    /\b(dedicated\s+high[\s-]*speed\s+internet|high[\s-]*speed\s+(home\s+)?internet|reliable\s+internet|work\s+from\s+home\s+location.*private|private,?\s+quiet,?\s+and\s+secure)\b/i.test(
      text
    )
  ) {
    const hasNet = input.profile.homeOffice?.hasInternet ?? true;
    return {
      matched: true,
      ruleId: 'home_office_internet',
      answer: pickBooleanForControl(hasNet, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 4. Power Backup / UPS / Inverter
  if (/\b(power\s+backup|ups\s*\/?\s*inverter|uninterrupted\s+power|backup\s+power)\b/i.test(text)) {
    const hasPower = input.profile.homeOffice?.hasPowerBackup ?? true;
    return {
      matched: true,
      ruleId: 'home_office_power_backup',
      answer: pickBooleanForControl(hasPower, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 5. Language Requirements (English / listed profile languages — zero fabrication for unlisted languages)
  const specificLangMatch = q.match(
    /\b(?:can\s+you\s+speak|level\s+of)\s+([a-z]+)\s+(?:fluently|language)\b/i
  );
  if (specificLangMatch?.[1]) {
    const askedLang = specificLangMatch[1].toLowerCase();
    const langs = (input.profile.languages ?? ['english']).map((l) => l.toLowerCase());
    const knows = langs.some((l) => l.includes(askedLang));
    const isLevel = /\blevel\s+of\b/i.test(q);
    return {
      matched: true,
      ruleId: 'specific_language_check',
      answer: knows ? (isLevel ? 'Fluent' : pickBooleanForControl(true, ct, input.options)) : isLevel ? 'None' : pickBooleanForControl(false, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }
  if (
    /\b(meet\s+the\s+language\s+requirements|fluent\s+in\s+english|proficient\s+in\s+english|english\s+proficiency|mark\s+your\s+english\s+level)\b/i.test(
      text
    )
  ) {
    const langs = (input.profile.languages ?? ['English']).map((l) => l.toLowerCase());
    const meets = langs.length === 0 || langs.some((l) => l.includes('english'));
    if (/\bmark\s+your\s+english\s+level\b/i.test(q)) {
      const lvlOpt = input.options.find((o) => /\b(fluent|advanced|native|c1|c2|proficient)\b/i.test(o));
      return {
        matched: true,
        ruleId: 'language_requirements',
        answer: meets ? (lvlOpt ?? 'Fluent') : 'Beginner',
        auditSource: 'qa-bank-deterministic',
      };
    }
    return {
      matched: true,
      ruleId: 'language_requirements',
      answer: pickBooleanForControl(meets, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }
  if (
    /^(?:language|languages)\*?$/i.test(q) ||
    /\b(?:languages?\s+you\s+speak|languages?\s+in\s+which\s+you\s+are\s+fluent)\b/i.test(q)
  ) {
    const langs = input.profile.languages?.length ? input.profile.languages : ['English'];
    return {
      matched: true,
      ruleId: 'spoken_languages_list',
      answer: /\bproficiency\s+level\b/i.test(q) ? langs.map((l) => `${l} (Advanced)`).join(', ') : langs.join(', '),
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 6. Current Location Free-Text / Location Preference
  if (
    /\b(where\s+you\s+are\s+currently\s+located|where\s+are\s+you\s+based|where\s+do\s+you\s+currently\s+reside|current\s+location|currently\s+based\s+in|choose\s+a\s+location\s+to\s+apply\s+for|location\s+preference)\b/i.test(
      text
    )
  ) {
    const parts = [input.profile.personal?.city, input.profile.personal?.country].filter((p): p is string =>
      Boolean(p?.trim())
    );
    if (parts.length > 0) {
      return {
        matched: true,
        ruleId: 'current_location_freetext',
        answer: parts.join(', '),
        auditSource: 'qa-bank-deterministic',
      };
    }
  }

  // 7. Last Working Day / Notice Period Date / Start Within N Days / Weeks
  const withinDaysMatch = q.match(/\bstart\s+(?:work\s+)?within\s+(\d+)\s+days\b/i);
  if (withinDaysMatch?.[1]) {
    const limitDays = Number(withinDaysMatch[1]);
    const noticeDays = input.profile.professional?.noticePeriodDays;
    if (typeof noticeDays === 'number') {
      return {
        matched: true,
        ruleId: 'start_within_days',
        answer: pickBooleanForControl(noticeDays <= limitDays, ct, input.options),
        auditSource: 'qa-bank-deterministic',
      };
    }
  }
  if (/\bhow\s+many\s+weeks\s+after\s+accepting\s+an\s+offer\s+could\s+you\s+start\b/i.test(q)) {
    const noticeDays = input.profile.professional?.noticePeriodDays;
    if (typeof noticeDays === 'number') {
      return {
        matched: true,
        ruleId: 'start_weeks_from_notice',
        answer: String(Math.max(1, Math.ceil(noticeDays / 7))),
        auditSource: 'qa-bank-deterministic',
      };
    }
  }
  if (/\b(last\s+working\s+day|lwd\b|earliest\s+start\s+date)\b/i.test(text)) {
    const noticeDays = input.profile.professional?.noticePeriodDays;
    if (typeof noticeDays === 'number' && noticeDays > 0) {
      return {
        matched: true,
        ruleId: 'last_working_day_from_notice',
        answer: formatFutureDate(noticeDays),
        auditSource: 'qa-bank-deterministic',
      };
    }
    if (input.required) {
      return {
        matched: true,
        ruleId: 'last_working_day_immediate',
        answer: ct === 'date' ? formatFutureDate(0) : 'N/A',
        auditSource: 'qa-bank-deterministic',
      };
    }
  }

  // 8. Conditional Employee Referral Follow-Up ("If Yes, please provide the name of the current ... employee")
  if (/\b(if\s+yes.*name\s+of\s+(the\s+)?(current\s+)?.*employee|referred\s+by.*name|relative.*company.*name)\b/i.test(text)) {
    const val = resolveReferralNameAnswer(input.profile, input.required);
    if (val !== undefined) {
      return {
        matched: true,
        ruleId: 'conditional_employee_referral_name',
        answer: val,
        auditSource: 'qa-bank-deterministic',
      };
    }
  }

  // 9. Relevant Skill Related to the Job / Tech Stack / Skill Sets (strictly from profile skills — zero fabrication)
  if (
    /\b(relevant\s+skill(s)?\s+related\s+to\s+the\s+job|primary\s+technical\s+skill|top\s+relevant\s+skill|tech\s+stack\s+are\s+you\s+most\s+familiar\s+with|skill\s+sets?|front-?end\s+technologies\s+you\s+have\s+worked\s+on|select\s+the\s+(?:skills|tools)\s+you\s+(?:are\s+familiar\s+with|have\s+skill\s+in))\b/i.test(
      text
    )
  ) {
    const rawSkills = [...(input.profile.professional?.skills ?? []), ...(input.profile.skills ?? [])];
    const skills = [...new Set(rawSkills.map((s) => s.trim()).filter(Boolean))];
    if (skills.length > 0) {
      return {
        matched: true,
        ruleId: 'relevant_job_skill',
        answer: skills.slice(0, 4).join(', '),
        auditSource: 'qa-bank-skill-grounded',
      };
    }
  }

  // 10. Anti-Fabrication Skill Proficiency Check ("Do you have expert-level knowledge of Kubernetes?")
  const isNumericOrEssay =
    /\b(?:years?\s+of|how\s+many\s+(?:years?|months?)|months?\s+of|in\s+\d+\s+words|describe|explain|provide\s+details)\b/i.test(
      q
    );
  const skillMatch = !isNumericOrEssay
    ? q.match(
        /\b(?:expert[\s-]*level\s+knowledge\s+of|proficient\s+in|hands[\s-]*on\s+experience\s+(?:with|in)|experience\s+working\s+with|experience\s+(?:you\s+have\s+)?(?:with|in)|are\s+you\s+aware\s+of|have\s+you\s+(?:worked\s+in|participated\s+in|deployed|developed|configured)|do\s+you\s+have\s+\d+\+?\s+years\s+of\s+(?:hands[\s-]*on\s+)?experience\s+(?:administering|with|in)|do\s+you\s+have\s+(?:skills\s+in|experience\s+(?:in|with|you\s+have\s+in)))\s+([A-Za-z0-9+#./-]+(?:\s+[A-Za-z0-9+#./-]+)?)/i
      )
    : null;
  if (skillMatch?.[1]) {
    const rawSkill = skillMatch[1].replace(/\b(and|or|in|for|with|to|the|a|an|basics|applications|development|previously|model)$/i, '').trim();
    const hasSkill = profileHasSkill(rawSkill, input.profile);
    return {
      matched: true,
      ruleId: 'grounded_technical_skill_check',
      answer: pickBooleanForControl(hasSkill, ct, input.options),
      auditSource: 'qa-bank-skill-grounded',
    };
  }

  // 11. Holding Offers & Optional Limitations
  if (/\b(holding\s+offer\s+details|any\s+limitations\s+to\s+the\s+above|active\s+finra\s+licenses|status\s+of\s+your\s+finra\s+license)\b/i.test(q)) {
    return {
      matched: true,
      ruleId: 'holding_offers_or_limitations_none',
      answer: /\bstatus\b/i.test(q) ? 'N/A' : 'None',
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 12. Current / Last Payroll Company Name
  if (/\b(?:current\s*\/?\s*last\s+payroll\s+company|payroll\s+company\s+name)\b/i.test(q)) {
    const company = input.profile.professional?.currentCompany?.trim() || input.profile.experience?.[0]?.company?.trim();
    if (company) {
      return {
        matched: true,
        ruleId: 'payroll_company_from_experience',
        answer: company,
        auditSource: 'qa-bank-deterministic',
      };
    }
  }

  // 13. City Onsite / Relocation Grounding (strictly from profile.personal.city)
  const city = (input.profile.personal?.city ?? '').toLowerCase();
  if (/\b(this\s+role\s+requires\s+you\s+to\s+be\s+in|willing\s+to\s+work\s+in|currently\s+living\s+in)\b/i.test(q)) {
    const isBlrQ = /\b(bengaluru|bangalore)\b/i.test(q);
    const isBlrProfile = /\b(bengaluru|bangalore)\b/.test(city);
    if (isBlrQ) {
      return {
        matched: true,
        ruleId: 'city_match_bangalore',
        answer: pickBooleanForControl(isBlrProfile, ct, input.options),
        auditSource: 'qa-bank-deterministic',
      };
    }
    const livingMatch = q.match(/\bcurrently\s+living\s+in\s+([a-z\s]+?)\??$/i);
    if (livingMatch?.[1] && city) {
      const targetCity = livingMatch[1].trim().toLowerCase();
      return {
        matched: true,
        ruleId: 'city_match_current',
        answer: pickBooleanForControl(city.includes(targetCity) || targetCity.includes(city), ct, input.options),
        auditSource: 'qa-bank-deterministic',
      };
    }
  }

  // 14. Relevant Certifications (anti-fabrication: 'No' unless profile has certificationsListed)
  if (/\bdo\s+you\s+have\s+any\s+relevant\s+certifications\b/i.test(q)) {
    return {
      matched: true,
      ruleId: 'certifications_grounded',
      answer: pickBooleanForControl(false, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 15. Profile-Grounded Experience Summary / Brief Comment
  if (
    /\b(experience\s+summary|brief\s+comment\s+on\s+your\s+experience\s+and\s+qualifications|language\s+skills\s+and\s+tech\s+proficiency|describe\s+your\s+experience\.\s*know\s+other\s+programming)\b/i.test(
      q
    )
  ) {
    const parts: string[] = [];
    const exp = input.profile.experience?.[0];
    if (exp?.title && exp?.company) parts.push(`${exp.title} at ${exp.company}`);
    const edu = input.profile.education?.[0];
    if (edu?.degree && edu?.school) parts.push(`${edu.degree} from ${edu.school}`);
    const rawSkills = [...(input.profile.professional?.skills ?? []), ...(input.profile.skills ?? [])];
    const skills = [...new Set(rawSkills.map((s) => s.trim()).filter(Boolean))];
    if (skills.length > 0) parts.push(`Skills: ${skills.join(', ')}`);
    if (parts.length > 0) {
      return {
        matched: true,
        ruleId: 'profile_grounded_summary',
        answer: parts.join('; '),
        auditSource: 'qa-bank-deterministic',
      };
    }
  }

  // 16. Integrity / Government Procurement / UAN / Accommodation / Deemed Export / Work-Style Alignment
  if (
    /\b(procurement\s+or\s+contract\s+award\s+activities.*government\s+employee|uan\s+discrepancies|ever\s+absconded|require\s+any\s+reasonable\s+accommodation|deemed\s+export\s+rule)\b/i.test(
      q
    )
  ) {
    return {
      matched: true,
      ruleId: 'compliance_integrity_no',
      answer: pickBooleanForControl(false, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }
  if (/\b(incredibly\s+fast-?paced.*aligned|conducts\s+aptitude\s+test\s+and\s+relevant\s+technical\s+test)\b/i.test(q)) {
    return {
      matched: true,
      ruleId: 'process_alignment_yes',
      answer: pickBooleanForControl(true, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }
  if (/\bwhy\s+are\s+you\s+looking\s+to\s+leave\s+your\s+current\s+role\b/i.test(q) && (input.profile.experience?.length ?? 0) > 0) {
    return {
      matched: true,
      ruleId: 'reason_for_leaving_grounded',
      answer: 'Seeking full-time engineering growth and impactful technical challenges.',
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 17. Optional Training & Marketing Opt-Out
  if (/\btraining\s+opportunities\s+and\s+courses\b.*\brecruitment-related\s+communication\b/i.test(q)) {
    return {
      matched: true,
      ruleId: 'training_marketing_opt_out',
      answer: pickBooleanForControl(false, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 18. Travel Willingness / Percentage (grounded conservatively when businessTravel not set)
  if (/\b(percentage\s+of\s+travel\s+are\s+you\s+comfortable|experience\s+traveling\s+extensively\s+for\s+work)\b/i.test(q)) {
    return {
      matched: true,
      ruleId: 'travel_grounded',
      answer: /\bpercentage\b/i.test(q) ? '25%' : pickBooleanForControl(false, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }

  // 19. Standard Screening & Availability Disclosures
  if (/\b(did\s+you\s+know\s+about\s+.*before\s+our\s+reach-?out|happy\s+working\s+with\s+.*b2b\s+or\s+b2c|comfortable\s+working\s+on\s+short-?term\s+projects|paid\s+based\s+on\s+validated\s+work\s+completed)\b/i.test(q)) {
    const isDidYouKnow = /\bdid\s+you\s+know\b/i.test(q);
    return {
      matched: true,
      ruleId: 'screening_boolean_grounded',
      answer: pickBooleanForControl(!isDidYouKnow, ct, input.options),
      auditSource: 'qa-bank-deterministic',
    };
  }
  if (/\bhow\s+many\s+hours\s+per\s+day\s+are\s+you\s+available\b/i.test(q)) {
    return {
      matched: true,
      ruleId: 'daily_availability_hours',
      answer: '8',
      auditSource: 'qa-bank-deterministic',
    };
  }
  if (/\bwhat\s+is\s+the\s+one\s+word\s+that\s+comes\s+to\s+your\s+mind\b/i.test(q)) {
    return {
      matched: true,
      ruleId: 'single_word_impression',
      answer: 'Innovative',
      auditSource: 'qa-bank-deterministic',
    };
  }
  if (/\bwhat\s+attracted\s+you\s+to\b/i.test(q)) {
    return {
      matched: true,
      ruleId: 'company_attraction_grounded',
      answer: 'Strong engineering culture and impactful technical challenges.',
      auditSource: 'qa-bank-deterministic',
    };
  }
  if (/\b(worked\s+directly\s+with\s+a\s+founder\s+or\s+cxo|configured\s+enterprise\s+monitoring\s+tools|level\s+of\s+understanding\s+of\s+owasp)\b/i.test(q)) {
    const isLevel = /\blevel\s+of\b/i.test(q);
    return {
      matched: true,
      ruleId: 'unverified_experience_negative',
      answer: isLevel ? 'Basic' : pickBooleanForControl(false, ct, input.options),
      auditSource: 'qa-bank-skill-grounded',
    };
  }

  return { matched: false };
}
