export interface CandidateFitInput {
  title?: string | null;
  location?: string | null;
  company?: string | null;
  url?: string | null;
  description?: string | null;
  id?: string;
  ats?: string;
  isHourlyFresh?: boolean;
  allowSenior?: boolean;
  allowMismatched?: boolean;
  allowForeign?: boolean;
  allowPlainRemote?: boolean;
}

export interface CandidateFitResult {
  allowed: boolean;
  eligible: boolean;
  score: number;
  reasons: string[];
  reason?: string;
  priorityBonus: number;
  isBengaluru: boolean;
  isIndia: boolean;
}

export declare const ISOLATED_TENANTS: Set<string>;
export declare const POLLUTER_ORG_OR_URL_RE: RegExp;
export declare const FOREIGN_COMMA_TITLE_LOCK_RE: RegExp;
export declare const SENIOR_TITLE_REGEX: RegExp;
export declare const JUNIOR_OVERRIDE_REGEX: RegExp;
export declare const NON_TECH_TITLE_REGEX: RegExp;
export declare const WHITELIST_SOFTWARE_TITLE_REGEX: RegExp;
export declare const TECH_ROLE_SIGNAL_REGEX: RegExp;
export declare const INDIA_LOCATION_REGEX: RegExp;
export declare const BENGALURU_REGEX: RegExp;
export declare const US_STATE_SUFFIX_RE: RegExp;
export declare const FOREIGN_UPPER_TOKEN_RE: RegExp;
export declare const ISO_FOREIGN_SUFFIX_RE: RegExp;
export declare const REMOTE_NOISE_STRIP_RE: RegExp;
export declare const FOREIGN_REMOTE_GEO_LOCK_REGEX: RegExp;
export declare const FOREIGN_ONLY_LOCATION_REGEX: RegExp;
export declare const OPEN_POOL_RE: RegExp;
export declare const HARD_HARDWARE_OR_DOMAIN_EXCLUDE_RE: RegExp;

export declare function evaluateCandidateJobFit(input?: CandidateFitInput): CandidateFitResult;
