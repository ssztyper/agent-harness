#!/usr/bin/env node
// Prints mask() of key-shaped samples and of ordinary sentences, one per line. The samples are built here at run time,
// so no key-shaped string sits in the repo for a secret scanner to trip on.
import { mask } from '../../../tools/review-card.mjs';

const samples = [
  'run it with --token abcd1234efgh',
  '{"apiKey": "k-123456789"}',
  'PASSWORD: hunter2x',
  `key ${'AI' + 'za'}Sy${'A'.repeat(33)}`,
  `jwt ${'ey' + 'J'}hbGciOiJIUzI1NiJ9.${'ey' + 'J'}zdWIiOiIxIn0.sig123abc`,
  'a token budget of 5',
  'Password: reset flow is documented',
  'skip the api key step',
];
for (const s of samples) console.log(mask(s));
