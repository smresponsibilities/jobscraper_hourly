import { matchBestOption } from '../src/autoapply/aihawk.js';

const choices = [
  { label: 'Male', value: 'Male' },
  { label: 'Female', value: 'Female' },
  { label: 'Do not wish to disclose', value: 'Do not wish to disclose' }
];

console.log('Match Prefer not to say:', matchBestOption('Prefer not to say', choices));
console.log('Match Do not wish to disclose:', matchBestOption('Do not wish to disclose', choices));
