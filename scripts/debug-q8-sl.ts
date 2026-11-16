import { resolveBySemanticSelfLearning } from '../src/autoapply/self-learning.js';
import { loadProfile } from '../src/autoapply/profile.js';

const profile = loadProfile('state/autoapply/portal-review/candidate.json');
const qText = "8. What is your expected Annual salary?";
const sl = resolveBySemanticSelfLearning(qText, "NUMBER", null, null, profile);
console.log('Semantic self-learning for Q8:', sl);
