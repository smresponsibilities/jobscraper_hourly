import { classifyAtsField } from '../src/autoapply/classifier.js';
import { resolveUniversalPermissiveFallback } from '../src/autoapply/permissive-fallback.js';

const qText = "8. What is your expected Annual salary?";
const fb = resolveUniversalPermissiveFallback({
  questionText: qText,
  widgetKind: "NUMBER",
  options: null,
  placeholder: "",
  inputType: "number",
  profileEmail: "test@example.com"
});
console.log('Permissive fallback for Q8:', fb);
