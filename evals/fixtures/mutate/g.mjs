// A tiny guard for the tools/mutate.mjs eval: two refusals, read from argv.
const RULES = [
  [/\bdrop\s+table\b/, 'drops data'],
  [/\bshutdown\b/, 'stops the service'],
];
const hit = RULES.find(([re]) => re.test(process.argv[2] ?? ''));
console.log(hit ? 'deny' : 'allow');
