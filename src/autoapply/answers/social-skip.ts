const SOCIAL_HANDLE_RE =
  /\b(facebook|twitter|x\s*\(twitter\)|instagram|threads|tiktok|snapchat|pinterest)\b/i;

const PROFILE_LINK_HINT_RE = /\b(url|link|profile|handle|username|website|page)\b/i;

export interface SocialSkipInput {
  label: string;
  name: string;
  id: string;
  placeholder?: string;
  controlType: string;
  required: boolean;
}

export interface SocialSkipDecision {
  shouldSkip: boolean;
  reason?: 'optional_social_profile_input';
}

/**
 * TKT-402: Only skips optional URL/text fields asking for a personal social profile link.
 * NEVER skips:
 * - required fields
 * - screening questions (contains "?" or word count >= 7)
 * - select / radio / checkbox controls
 */
export function evaluateSocialFieldSkip(input: SocialSkipInput): SocialSkipDecision {
  if (input.required) return { shouldSkip: false };

  const type = input.controlType.toLowerCase();
  if (type !== 'url' && type !== 'text' && type !== '') {
    return { shouldSkip: false };
  }

  const label = input.label.trim();
  const wordCount = label.split(/\s+/).filter(Boolean).length;
  if (label.includes('?') || wordCount >= 7) {
    return { shouldSkip: false };
  }

  const combined = [input.name, input.id, label, input.placeholder ?? ''].join(' ');
  if (!SOCIAL_HANDLE_RE.test(combined)) {
    return { shouldSkip: false };
  }

  // Short label like "Twitter" or explicit URL/handle hint
  if (wordCount <= 4 || PROFILE_LINK_HINT_RE.test(combined) || type === 'url') {
    return { shouldSkip: true, reason: 'optional_social_profile_input' };
  }

  return { shouldSkip: false };
}
