/** Smoke test for the balance dock's pure helpers, extracted from client.js. */
const fs = require('fs');
const src = fs.readFileSync(process.argv[2] ?? 'client.js', 'utf8');

function grab(startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a);
  if (a === -1 || b === -1) throw new Error(`markers not found: ${startMarker}`);
  return src.slice(a, b + endMarker.length);
}

function grabFn(name) {
  const a = src.indexOf(`function ${name}(`);
  if (a === -1) throw new Error(`function not found: ${name}`);
  let depth = 0;
  let b = src.indexOf('{', a);
  let i = b;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) break; }
  }
  return src.slice(a, i + 1);
}

const consts = ['SPEND_CURRENCY', 'CURRENCY_SYMBOL', 'BEIJING_OFFSET_MS', 'PEAK_PRICES', 'FALLBACK_MODEL', 'DEEPSEEK_PROVIDERS']
  .map((n) => grab(`const ${n} =`, n === 'PEAK_PRICES' ? '};' : ';'))
  .join('\n');
const fns = ['isDeepSeek', 'beijingTime', 'isPeakTime', 'ratesFor', 'spendOf', 'formatMoney', 'formatTokens']
  .map(grabFn)
  .join('\n');
const pure = new Function(`${consts}\n${fns}\nreturn { isDeepSeek, beijingTime, isPeakTime, ratesFor, spendOf, formatMoney, formatTokens };`)();

let failed = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok ' : 'FAIL'} ${label}${ok ? '' : `  got=${JSON.stringify(actual)} want=${JSON.stringify(expected)}`}`);
}

// Provider gating.
check('deepseek-account is DeepSeek', pure.isDeepSeek('deepseek-account'), true);
check('deepseek-official is DeepSeek', pure.isDeepSeek('deepseek-official'), true);
check('custom deepseek-api-key-eu is DeepSeek', pure.isDeepSeek('deepseek-api-key-eu'), true);
check('zai-coding-cn is foreign', pure.isDeepSeek('zai-coding-cn'), false);
check('undefined provider is foreign', pure.isDeepSeek(undefined), false);
check('lookalike provider is foreign', pure.isDeepSeek('notdeepseek'), false);

// Beijing wall clock and peak windows (machine runs Europe/Moscow, UTC+3).
const mondayBeijing10 = new Date('2026-11-09T02:00:00Z'); // 10:00 Beijing, Monday
const mondayBeijing15 = new Date('2026-11-09T07:00:00Z'); // 15:00 Beijing, Monday
const mondayBeijing20 = new Date('2026-11-09T12:00:00Z'); // 20:00 Beijing, Monday
const sundayBeijing10 = new Date('2026-11-08T02:00:00Z'); // 10:00 Beijing, Sunday
check('beijing hour from UTC+3 host', pure.beijingTime(mondayBeijing10).getUTCHours(), 10);
check('mon 10:00 Beijing is peak', pure.isPeakTime(mondayBeijing10), true);
check('mon 15:00 Beijing is peak', pure.isPeakTime(mondayBeijing15), true);
check('mon 20:00 Beijing is off-peak', pure.isPeakTime(mondayBeijing20), false);
check('sun 10:00 Beijing is off-peak', pure.isPeakTime(sundayBeijing10), false);

// Rates: known model, unknown model falls back to Flash without throwing.
const peakRates = pure.ratesFor('deepseek-flash', mondayBeijing10);
check('known model flagged known', peakRates.known, true);
check('known model kept', peakRates.model, 'deepseek-flash');
check('peak cacheMiss', peakRates.cacheMiss, 0.3);
const unknownRates = pure.ratesFor('deepseek-super-nova', mondayBeijing10);
check('unknown model flagged unknown', unknownRates.known, false);
check('unknown model falls back to Flash', unknownRates.model, 'deepseek-flash');
check('undefined model falls back safely', pure.ratesFor(undefined, mondayBeijing10).model, 'deepseek-flash');
const idleRates = pure.ratesFor('deepseek-flash', mondayBeijing20);
check('off-peak halves cacheMiss', idleRates.cacheMiss, 0.15);

// Spend from the four billing buckets (sizes from a real cached session).
const usage = { uncachedInputTokens: 253459, cacheReadTokens: 25370624, cacheWriteTokens: 0, outputTokens: 149288 };
const spend = pure.spendOf(usage, peakRates);
check('spend is finite', Number.isFinite(spend), true);
check('spend positive', spend > 0, true);
check('spend of empty usage is 0', pure.spendOf(undefined, peakRates), 0);
console.log(`     sample session spend at peak: ${pure.formatMoney(spend, 'USD')}`);

// Money and token formatting.
check('CNY glyph', pure.formatMoney(12.5, 'CNY'), '¥12.50');
check('USD glyph', pure.formatMoney(0, 'USD'), '$0.00');
check('small USD trims zeros', pure.formatMoney(0.005, 'USD'), '$0.005');
check('tiny USD keeps precision', pure.formatMoney(0.0000012, 'USD'), '$0.000001');
check('unknown currency uses code', pure.formatMoney(1, 'EUR'), 'EUR 1.00');
check('NaN money reads 0.00', pure.formatMoney(NaN, 'USD'), '$0.00');
check('tokens under 1K', pure.formatTokens(640), '640');
check('tokens K', pure.formatTokens(34567), '35K');
check('tokens M', pure.formatTokens(2_500_000), '2.5M');
check('NaN tokens read 0', pure.formatTokens(NaN), '0');

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
