export interface MinimalProfileShape {
  skills?: string[];
  personal?: {
    city?: string;
    state?: string;
    country?: string;
  };
  professional?: {
    skills?: string[];
    noticePeriodDays?: number;
    totalYearsExperience?: number | string;
    primaryDiscipline?: string;
    summary?: string;
    currentCompany?: string;
    currentTitle?: string;
    currentSalary?: number;
    expectedSalary?: number;
    salaryCurrency?: string;
    workPreference?: 'remote' | 'hybrid' | 'onsite';
  };
  compensation?: {
    expectedSalaryINR?: number;
    currentSalaryINR?: number;
    variablePayINR?: number;
    expectedSalaryUSD?: number;
    hourlyRateUSD?: number;
    monthlySalaryINR?: number;
    currency?: string;
    salaryRange?: string;
  };
  applicationPreferences?: {
    spokenLanguages?: string[];
    annualSalaryRangeINR?: { minimum: number; maximum: number };
    workCountries?: string[];
    relocationCountries?: string[];
    demographicDisclosure?: string;
  };
  eeo?: {
    gender?: string;
    raceOrEthnicity?: string;
  };
  referralSources?: string[];
  unlistedSkillYears?: number;
  education?: Array<{
    school?: string;
    degree?: string;
    fieldOfStudy?: string;
  }>;
  experience?: Array<{
    company?: string;
    title?: string;
    startDate?: string;
    endDate?: string;
    current?: boolean;
    description?: string;
  }>;
  workAuthorization?: {
    authorizedToWork?: boolean;
    requiresSponsorship?: boolean;
    formerEmployee?: boolean;
  };
  declarations?: {
    relativesAtCompany?: boolean;
    relativeName?: string;
  };
  homeOffice?: {
    hasInternet?: boolean;
    hasPowerBackup?: boolean;
  };
  languages?: string[];
}

/** TKT-401: Indian State & UT alias map for Workday / Greenhouse typeaheads. */
const INDIAN_STATE_ALIASES: Record<string, string[]> = {
  'andhra pradesh': ['ap', 'andhra'],
  'arunachal pradesh': ['ar'],
  'assam': ['as'],
  'bihar': ['br'],
  'chhattisgarh': ['cg', 'ct'],
  'delhi': ['dl', 'new delhi', 'nct of delhi', 'national capital territory of delhi'],
  'goa': ['ga'],
  'gujarat': ['gj'],
  'haryana': ['hr'],
  'himachal pradesh': ['hp'],
  'jammu and kashmir': ['jk', 'j&k'],
  'jharkhand': ['jh'],
  'karnataka': ['ka', 'bengaluru', 'bangalore'],
  'kerala': ['kl'],
  'madhya pradesh': ['mp'],
  'maharashtra': ['mh'],
  'odisha': ['or', 'od', 'orissa'],
  'punjab': ['pb'],
  'rajasthan': ['rj'],
  'tamil nadu': ['tn', 'tamilnadu'],
  'telangana': ['ts', 'tg'],
  'uttar pradesh': ['up'],
  'uttarakhand': ['uk', 'ut', 'uttaranchal'],
  'west bengal': ['wb'],
  'chandigarh': ['ch'],
  'puducherry': ['py', 'pondicherry'],
};

function normToken(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** TKT-401: Null-safe boolean resolution (undefined defaults to false for formerEmployee / relatives). */
export function resolveFormerEmployeeAnswer(profile: MinimalProfileShape): 'Yes' | 'No' {
  return (profile.workAuthorization?.formerEmployee ?? false) ? 'Yes' : 'No';
}

export function resolveRelativesAtCompanyAnswer(profile: MinimalProfileShape): 'Yes' | 'No' {
  return (profile.declarations?.relativesAtCompany ?? false) ? 'Yes' : 'No';
}

export function resolveReferralNameAnswer(
  profile: MinimalProfileShape,
  required: boolean
): string | undefined {
  const hasRelatives = profile.declarations?.relativesAtCompany ?? false;
  if (hasRelatives && profile.declarations?.relativeName?.trim()) {
    return profile.declarations.relativeName.trim();
  }
  return required ? 'N/A' : undefined;
}

/** TKT-401: Cascades education[0].fieldOfStudy -> degree -> professional.primaryDiscipline. */
export function resolveDisciplineAnswer(profile: MinimalProfileShape): string | undefined {
  const edu = profile.education?.[0];
  const candidate =
    edu?.fieldOfStudy?.trim() ||
    edu?.degree?.trim() ||
    profile.professional?.primaryDiscipline?.trim();
  return candidate && candidate.length > 0 ? candidate : undefined;
}

/** TKT-401: Derives total years of experience from experience[] if totalYearsExperience is unset. */
export function resolveTotalExperienceYears(profile: MinimalProfileShape): string {
  const explicit = profile.professional?.totalYearsExperience;
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
    return String(explicit).trim();
  }

  const roles = profile.experience ?? [];
  if (roles.length === 0) return '0';

  let totalMonths = 0;
  const now = new Date();

  for (const role of roles) {
    if (!role.startDate) continue;
    const start = new Date(role.startDate.length === 7 ? `${role.startDate}-01` : role.startDate);
    if (Number.isNaN(start.getTime())) continue;

    const end =
      role.current || !role.endDate
        ? now
        : new Date(role.endDate.length === 7 ? `${role.endDate}-01` : role.endDate);
    if (Number.isNaN(end.getTime())) continue;

    const months = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
    if (months > 0) totalMonths += months;
  }

  const years = Math.max(0, Math.round((totalMonths / 12) * 10) / 10);
  return String(years >= 1 ? Math.floor(years) : years);
}

/** TKT-401: Matches a profile state/UT against dropdown/typeahead options using canonical + alias forms. */
export function matchRegionStateOption(
  rawState: string | undefined,
  options: string[]
): string | undefined {
  if (!rawState?.trim()) return undefined;
  const stateNorm = normToken(rawState);

  // Build candidate set: raw state + canonical Indian state + aliases
  const candidates = new Set<string>([stateNorm]);
  for (const [canonical, aliases] of Object.entries(INDIAN_STATE_ALIASES)) {
    if (canonical === stateNorm || aliases.includes(stateNorm)) {
      candidates.add(canonical);
      for (const a of aliases) candidates.add(a);
    }
  }

  const cleanedOptions = options.filter((o) => o.trim() !== '' && !/^select\b|^choose\b|^--/i.test(o.trim()));
  if (cleanedOptions.length === 0) return rawState.trim();

  // Exact match first, then substring match
  for (const opt of cleanedOptions) {
    if (candidates.has(normToken(opt))) return opt;
  }
  for (const opt of cleanedOptions) {
    const optNorm = normToken(opt);
    for (const c of candidates) {
      if (c.length >= 3 && (optNorm.includes(c) || c.includes(optNorm))) return opt;
    }
  }

  return rawState.trim();
}
