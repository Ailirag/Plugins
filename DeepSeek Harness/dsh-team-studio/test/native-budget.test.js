import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeBudget } from '../native-budget.js';
const options = extra => ({ maxSteps: 4, maxMessages: 2, maxParallel: 2, timeoutSeconds: 10, maxOutputTokens: 100, maxTotalTokens: 1000, ...extra });
const used = { inputTokens: 10, outputTokens: 20 };

test('total token policy is explicit and required, never derived from output token cap', () => {
  const value = options(); delete value.maxTotalTokens;
  assert.throws(() => createNativeBudget(value), /POLICY/);
  assert.throws(() => createNativeBudget({ ...options(), maxTokens: 1000 }), /POLICY/);
});
test('policy is immutable and caller mutation cannot expand admitted resources', () => {
  const value = options(); const budget = createNativeBudget(value); value.maxSteps = 500;
  assert.equal(budget.policy.maxSteps, 4); assert.ok(Object.isFrozen(budget.policy)); assert.ok(Object.isFrozen(budget));
});
test('all native actors share one model request and usage ledger', () => {
  const budget = createNativeBudget(options());
  const root = budget.reserveModel('actual-root'), child = budget.reserveModel('actual-child');
  budget.finishModel(root, used); budget.finishModel(child, used);
  assert.equal(budget.snapshot().steps, 2); assert.equal(budget.snapshot().totalTokens, 60); assert.equal(budget.snapshot().activeModels, 0);
});
test('parallel saturation rejects explicitly without creating a hidden queue or closing valid requests', () => {
  const budget = createNativeBudget(options({ maxParallel: 1 })); const permit = budget.reserveModel('root');
  assert.throws(() => budget.reserveModel('child'), /BUSY/); assert.equal(budget.signal.aborted, false);
  budget.finishModel(permit, used); const next = budget.reserveModel('child'); budget.finishModel(next, used);
});
test('actual request attempts consume steps even when usage is zero', () => {
  const budget = createNativeBudget(options({ maxSteps: 1 }));
  budget.finishModel(budget.reserveModel('root'), { inputTokens: 0, outputTokens: 0 });
  assert.throws(() => budget.reserveModel('root'), /STEPS/); assert.equal(budget.signal.aborted, true);
});
test('private model permit cannot be forged or JSON cloned', () => {
  const budget = createNativeBudget(options()); const permit = budget.reserveModel('root');
  assert.throws(() => budget.finishModel({}, used), /PERMIT/);
  assert.throws(() => budget.finishModel(JSON.parse(JSON.stringify(permit)), used), /PERMIT/);
  assert.equal(budget.snapshot().activeModels, 1); budget.finishModel(permit, used);
});
test('foreign factory permit cannot release or charge another factory', () => {
  const first = createNativeBudget(options()), second = createNativeBudget(options()); const permit = first.reserveModel('root');
  assert.throws(() => second.finishModel(permit, used), /PERMIT/); assert.equal(first.snapshot().activeModels, 1);
  first.finishModel(permit, used); assert.equal(second.snapshot().totalTokens, 0);
});
test('a settled model permit cannot replay usage or release twice', () => {
  const budget = createNativeBudget(options()); const permit = budget.reserveModel('root'); budget.finishModel(permit, used);
  assert.throws(() => budget.finishModel(permit, used), /PERMIT/); assert.equal(budget.snapshot().totalTokens, 30);
});
test('missing actual usage releases the model slot but closes unknown rather than recording zero cost', () => {
  const budget = createNativeBudget(options()); const permit = budget.reserveModel('root');
  assert.throws(() => budget.finishModel(permit), /USAGE_UNKNOWN/);
  assert.equal(budget.snapshot().activeModels, 0); assert.equal(budget.snapshot().unknownUsage, 1); assert.equal(budget.signal.aborted, true);
  assert.throws(() => budget.reserveModel('child'), /CLOSED/);
});
test('invalid or asynchronous usage is unknown and never treated as valid provider accounting', () => {
  for (const usage of [{ inputTokens: -1, outputTokens: 2 }, { inputTokens: NaN, outputTokens: 2 }, { inputTokens: 1.5, outputTokens: 2 }, Promise.resolve(used), Object.defineProperty({ outputTokens: 2 }, 'inputTokens', { get() { throw Error('usage failure'); } })]) {
    const budget = createNativeBudget(options()); const permit = budget.reserveModel('root');
    assert.throws(() => budget.finishModel(permit, usage), /USAGE_UNKNOWN/); assert.equal(budget.snapshot().activeModels, 0);
  }
});
test('reported total overshoot remains honest evidence and aborts other in-flight calls and future effects', () => {
  const budget = createNativeBudget(options({ maxTotalTokens: 40 })); const root = budget.reserveModel('root'), child = budget.reserveModel('child');
  budget.finishModel(root, { inputTokens: 35, outputTokens: 10 }); assert.equal(budget.signal.aborted, true);
  assert.equal(budget.snapshot().totalTokens, 45); assert.equal(budget.snapshot().remainingTokens, 0);
  budget.finishModel(child, used); assert.equal(budget.snapshot().totalTokens, 75);
  assert.throws(() => budget.consumeMessage('root'), /CLOSED/); assert.throws(() => budget.reserveModel('root'), /CLOSED/);
});
test('per-request output cap is separate and a violated actual output report closes the budget', () => {
  const budget = createNativeBudget(options({ maxOutputTokens: 10 })); const permit = budget.reserveModel('root');
  budget.finishModel(permit, { inputTokens: 1, outputTokens: 11 }); assert.equal(budget.signal.aborted, true); assert.equal(budget.snapshot().totalTokens, 12);
});
test('messages count attempted transport before effect and are never refunded for lost ACK', () => {
  const budget = createNativeBudget(options({ maxMessages: 1 })); budget.consumeMessage('root');
  assert.equal(budget.snapshot().messages, 1); assert.throws(() => budget.consumeMessage('child'), /MESSAGES/); assert.equal(budget.signal.aborted, true);
});
test('deadline is monotonic and closes all effects at or after the approved start deadline', () => {
  let now = 1000; const budget = createNativeBudget(options({ now: () => now })); now = 9000; budget.checkDeadline(); now = 1; budget.checkDeadline();
  assert.equal(budget.snapshot().elapsedMs, 8000); now = 11000; assert.throws(() => budget.checkDeadline(), /DEADLINE/);
  assert.equal(budget.signal.aborted, true); assert.throws(() => budget.consumeMessage('root'), /CLOSED/);
});
test('explicit close fences new effects but still accepts settlement of an already-issued permit', () => {
  const budget = createNativeBudget(options()); const permit = budget.reserveModel('root'); budget.close('halt');
  budget.finishModel(permit, used); assert.equal(budget.snapshot().totalTokens, 30); assert.equal(budget.snapshot().activeModels, 0);
  assert.throws(() => budget.reserveModel('root'), /CLOSED/); assert.throws(() => budget.consumeMessage('root'), /CLOSED/);
});
