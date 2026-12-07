// GOAL-AI-ENGINEERING (2026-12-08): campaign goal module — prioritise AI/ML
// engineering requisitions in every submit-path candidate selection. Kept
// dependency-free so both tsx scripts and the plain .cjs wrapper can mirror it.
export const AI_CORE_TITLE_RE = /\b(?:ai|artificial intelligence|ml|machine learning|deep learning|llm|llms|genai|generative ai|nlp|computer vision|mlops|applied ai|ai\/ml)\b/i;
export const AI_ADJACENT_TITLE_RE = /\b(?:data (?:scientist|engineer|science|analyst)|analytics engineer|research engineer|algorithm(?:s|ic)? engineer|prompt engineer)\b/i;

/** 0 = core AI engineering, 1 = adjacent data/ML, 2 = everything else. */
export function aiEngineeringTier(title: string): 0 | 1 | 2 {
  const t = String(title || '');
  if (AI_CORE_TITLE_RE.test(t)) return 0;
  if (AI_ADJACENT_TITLE_RE.test(t)) return 1;
  return 2;
}
