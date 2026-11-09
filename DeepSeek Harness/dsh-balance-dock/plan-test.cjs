/** Test the plan-usage parser from index.js against a captured live response. */
const fs = require('fs');
const src = fs.readFileSync(process.argv[2] ?? 'index.js', 'utf8');

function grabFn(name) {
  const a = src.indexOf(`function ${name}(`);
  if (a === -1) throw new Error(`function not found: ${name}`);
  let depth = 0;
  let i = src.indexOf('{', a);
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) break; }
  }
  return src.slice(a, i + 1);
}

const pure = new Function(
  `${grabFn('normWindow')}\n${grabFn('pickWindows')}\nreturn { pickWindows, normWindow };`,
)();

let failed = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok ' : 'FAIL'} ${label}${ok ? '' : `  got=${JSON.stringify(actual)} want=${JSON.stringify(expected)}`}`);
}

const fixturePath = process.argv[3];
if (fixturePath && fs.existsSync(fixturePath)) {
  const live = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const parsed = pure.pickWindows(live.data.limits);
  check('five-hour window picked (smaller quota)', parsed.fiveHour, {
    percentage: 6,
    used: 1802,
    limit: 28000,
    resetAt: 1794174774876,
  });
  check('weekly window picked', parsed.weekly, {
    percentage: 14,
    used: 20843,
    limit: 140000,
    resetAt: 1794165610997,
  });
} else {
  console.log('SKIP live-fixture checks (pass captured JSON as argv[3], e.g. /tmp/zai-quota.json)');
}
check('missing limits degrade to empty', pure.pickWindows(undefined), { fiveHour: undefined, weekly: undefined });
check('non-numeric percentage dropped', pure.pickWindows([{ percentage: 'x' }, { percentage: 3, usage: 10, currentValue: 1 }]).fiveHour, { percentage: 3, used: 1, limit: 10, resetAt: undefined });

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
