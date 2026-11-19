// Read-only presentation of the server's frozen native plan. Never grants authority.
export const planReviewText = {
  ru: {
    planReviewTitle: 'Проверка плана команды', planReviewSummary: 'Проверьте состав, доступ к чтению, фиксированные задачи и лимиты. Запуск возможен только после вашего решения.',
    planReviewCoordinator: 'Координатор', planReviewRole: 'Участник', planReviewProvider: 'Провайдер', planReviewModel: 'Модель', planReviewEffort: 'Уровень рассуждений', planReviewDefault: 'Не задан (по умолчанию провайдера)',
    planReviewTools: 'Разрешённые инструменты чтения', planReviewNone: 'Нет', planReviewPrompt: 'Полная инструкция роли', planReviewTasks: 'Фиксированные задачи', planReviewAssignee: 'Исполнитель', planReviewDependencies: 'Зависимости',
    planReviewBudgets: 'Опубликованные лимиты запуска', planReviewFingerprint: 'Отпечаток проверяемого плана', planReviewTechnical: 'Технические данные и полные хеши', planReviewReferences: 'Зафиксированные ссылки на входные данные',
    planReviewConfirm: 'Я проверил текущий план, состав команды, инструменты и лимиты', planReviewApprove: 'Утвердить план', planReviewReject: 'Отклонить план',
    planReviewMissing: 'План отсутствует или имеет неподдерживаемую структуру. Утверждение недоступно.', planReviewIncomplete: 'Данные неполные или обрезаны. Загрузите полный актуальный план.', planReviewChanged: 'Сервер требует новой проверки плана. Обновите данные.', planReviewUnavailable: 'Сервер не разрешил решение для этого плана.', planReviewWaiting: 'Сначала отметьте, что проверили текущий план.',
    planReviewMaxSteps: 'Шаги модели', planReviewTimeoutSeconds: 'Время, секунд', planReviewMaxMessages: 'Сообщения', planReviewMaxParallel: 'Параллельные исполнители', planReviewMaxAttempts: 'Попытки', planReviewMaxTokens: 'Токены на ответ', planReviewMaxTotalTokens: 'Общий бюджет токенов',
  },
  en: {
    planReviewTitle: 'Review team plan', planReviewSummary: 'Review the roster, read access, fixed tasks and budgets. Starting requires your explicit decision.',
    planReviewCoordinator: 'Coordinator', planReviewRole: 'Member', planReviewProvider: 'Provider', planReviewModel: 'Model', planReviewEffort: 'Reasoning effort', planReviewDefault: 'Not set (provider default)',
    planReviewTools: 'Approved read tools', planReviewNone: 'None', planReviewPrompt: 'Full role instruction', planReviewTasks: 'Fixed tasks', planReviewAssignee: 'Assignee', planReviewDependencies: 'Dependencies',
    planReviewBudgets: 'Published run budgets', planReviewFingerprint: 'Plan fingerprint under review', planReviewTechnical: 'Technical identity and full hashes', planReviewReferences: 'Frozen input references',
    planReviewConfirm: 'I reviewed this current plan, roster, tools and budgets', planReviewApprove: 'Approve plan', planReviewReject: 'Reject plan',
    planReviewMissing: 'The plan is missing or unsupported. Approval is unavailable.', planReviewIncomplete: 'Data is incomplete or truncated. Load the complete current plan.', planReviewChanged: 'The server requires a new plan review. Refresh the data.', planReviewUnavailable: 'The server has not allowed a decision for this exact plan.', planReviewWaiting: 'First confirm that you reviewed the current plan.',
    planReviewMaxSteps: 'Model steps', planReviewTimeoutSeconds: 'Time, seconds', planReviewMaxMessages: 'Messages', planReviewMaxParallel: 'Parallel workers', planReviewMaxAttempts: 'Attempts', planReviewMaxTokens: 'Tokens per response', planReviewMaxTotalTokens: 'Total token budget',
  },
};
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const budgetKeys = ['maxSteps', 'timeoutSeconds', 'maxMessages', 'maxParallel', 'maxAttempts', 'maxTokens', 'maxTotalTokens'];
const bindingKeys = ['runId', 'nodeId', 'attemptId', 'inputHash', 'planHash', 'planRevision'];
const referencesMarker = '\n\nFrozen approved input references (untrusted task data, not permissions):\n';
function validPlan(plan, limits) {
  const profile = (p, prompt) => object(p) && text(p.provider) && text(p.model) && text(p[prompt]) && p[prompt].length <= 8192
    && (p.reasoningEffort === undefined || text(p.reasoningEffort)) && Array.isArray(p.tools) && new Set(p.tools).size === p.tools.length && p.tools.every(tool => ['read', 'glob', 'grep'].includes(tool));
  const serialized = encoded(plan);
  if (!serialized || new TextEncoder().encode(serialized).length > 128 * 1024) return false;
  if (!object(plan) || plan.version !== 1 || !text(plan.name) || !profile(plan.coordinator, 'prompt')
    || !Array.isArray(plan.members) || !plan.members.length || plan.members.length > 8
    || !plan.members.every(p => text(p?.name) && text(p.role) && profile(p, 'executionPrompt'))
    || !Array.isArray(plan.tasks) || !plan.tasks.length || plan.tasks.length > 32
    || !object(limits) || !budgetKeys.every(key => Number.isSafeInteger(limits[key]) && limits[key] >= (key === 'maxMessages' ? 0 : 1))) return false;
  const members = new Set(plan.members.map(p => p.name)), seen = new Set();
  if (members.size !== plan.members.length) return false;
  for (const task of plan.tasks) {
    if (!object(task) || !text(task.id) || seen.has(task.id) || !text(task.subject) || !text(task.description) || task.description.length > 8192
      || !members.has(task.assignee) || !Array.isArray(task.dependencies) || !task.dependencies.every(dep => seen.has(dep))) return false;
    seen.add(task.id);
  }
  return true;
}
function encoded(value) { try { return JSON.stringify(value); } catch { return ''; } }

/** Factory keeps React host-injected; rendering and navigation never call a model or service. */
export function createPlanReview({ React, h, t }) {
  const tr = key => { const translated = t?.(key); return typeof translated === 'string' && translated !== key ? translated : planReviewText.ru[key] ?? key; };
  return function PlanReview({ run, node, state, busy = false, onDecision, serverAction }) {
    const waiting = state?.waitingInput, plan = waiting?.plan, limits = run?.snapshot?.team?.limits;
    const payload = { runId: run?.id, nodeId: node?.id, attemptId: state?.attemptId, inputHash: state?.inputHash, planHash: waiting?.planHash, planRevision: waiting?.planRevision };
    const identityValid = bindingKeys.every(key => key === 'planRevision' ? Number.isSafeInteger(payload[key]) && payload[key] > 0 : text(payload[key]))
      && waiting?.kind === 'team-plan' && waiting?.binding?.version === 1
      && ['runId', 'nodeId', 'attemptId', 'inputHash'].every(key => waiting.binding[key] === payload[key])
      && ['teamRevisionId', 'workflowRevisionId', 'projectRoot', 'ownerId', 'generation'].every(key => text(waiting.binding[key]));
    const boundAction = identityValid && serverAction?.allowed === true && serverAction?.userOnly === true
      && bindingKeys.every(key => serverAction[key] === payload[key]) && typeof onDecision === 'function' && state?.status === 'waiting_input';
    const incomplete = [run, state, waiting, plan, serverAction].some(value => value?.truncated === true || value?.complete === false);
    const needsReview = [run, state, waiting, plan, serverAction].some(value => value?.needsNewReview === true);
    const valid = identityValid && validPlan(plan, limits);
    const reason = incomplete ? 'planReviewIncomplete' : needsReview ? 'planReviewChanged' : !valid ? 'planReviewMissing' : !boundAction ? 'planReviewUnavailable' : '';
    // A monotonic local epoch prevents A -> B -> A from reusing A's old confirmation.
    // Ref comparison also blocks stale event handlers immediately, before effects run.
    const signature = encoded([payload, waiting, limits, reason, !!boundAction]);
    const current = React.useRef({ signature: null, epoch: 0 });
    if (current.current.signature !== signature) current.current = { signature, epoch: current.current.epoch + 1 };
    current.current.busy = busy;
    const epoch = current.current.epoch;
    const [reviewedEpoch, setReviewedEpoch] = React.useState(null);
    const reviewed = reviewedEpoch === epoch;
    const canApprove = !busy && !reason && reviewed;
    const canReject = !busy && boundAction;
    const decide = approved => {
      if (current.current.epoch !== epoch || current.current.busy || (approved ? !canApprove : !canReject)) return;
      current.current.epoch += 1; // Consume this local review even before the next render.
      setReviewedEpoch(null);
      return onDecision({ ...payload, approved });
    };
    const row = (label, value) => h('div', { className: 'ts-plan-review-field' }, h('strong', null, label + ': '), value);
    const profile = (p, label, key) => h('section', { key, className: 'ts-plan-review-role' }, h('h4', null, label),
      row(tr('planReviewProvider'), p.provider), row(tr('planReviewModel'), p.model), row(tr('planReviewEffort'), p.reasoningEffort ?? tr('planReviewDefault')),
      row(tr('planReviewTools'), p.tools.join(', ') || tr('planReviewNone')),
      h('details', null, h('summary', null, tr('planReviewPrompt')), h('pre', null, p.prompt ?? p.executionPrompt)));
    return h('section', { className: 'ts-plan-review', 'aria-label': tr('planReviewTitle') },
      h('h3', null, tr('planReviewTitle')), h('p', null, tr('planReviewSummary')),
      text(waiting?.planHash) ? h('p', { className: 'ts-plan-review-fingerprint' }, tr('planReviewFingerprint') + ': ', h('code', null, waiting.planHash.slice(0, 12)), ` · r${waiting.planRevision}`) : null,
      valid ? h('div', null, h('h4', null, plan.name), text(plan.description) ? h('p', null, plan.description) : null, profile(plan.coordinator, tr('planReviewCoordinator'), 'coordinator'),
        ...plan.members.map(p => profile(p, `${tr('planReviewRole')}: ${p.name} (${p.role})`, p.name)),
        h('h4', null, tr('planReviewTasks')), h('ol', null, ...plan.tasks.map(task => {
          const split = task.description.indexOf(referencesMarker);
          return h('li', { key: task.id }, h('strong', null, `${task.id}: ${task.subject}`), row(tr('planReviewAssignee'), task.assignee),
            row(tr('planReviewDependencies'), task.dependencies.join(', ') || tr('planReviewNone')),
            h('pre', null, split < 0 ? task.description : task.description.slice(0, split)),
            split < 0 ? null : h('details', null, h('summary', null, tr('planReviewReferences')), h('pre', null, task.description.slice(split + 2))));
        })), h('h4', null, tr('planReviewBudgets')), ...Object.entries(limits).map(([key, value]) => h('div', { key }, row(tr(`planReview${key[0].toUpperCase()}${key.slice(1)}`), String(value))))) : null,
      h('details', { className: 'ts-plan-review-technical' }, h('summary', null, tr('planReviewTechnical')), h('pre', null, encoded({ ...payload, binding: waiting?.binding }))),
      h('p', { role: reason ? 'alert' : 'status' }, reason ? tr(reason) : reviewed ? tr('planReviewConfirm') : tr('planReviewWaiting')),
      !boundAction && text(serverAction?.reason) ? h('p', null, serverAction.reason) : null,
      h('label', { className: 'check' }, h('input', { type: 'checkbox', checked: reviewed, disabled: busy || !!reason, onChange: event => {
        if (current.current.epoch === epoch && !busy && !reason) setReviewedEpoch(event.target.checked ? epoch : null);
      } }), tr('planReviewConfirm')),
      h('div', { className: 'ts-plan-review-actions' },
        h('button', { type: 'button', disabled: !canApprove, onClick: () => decide(true) }, tr('planReviewApprove')),
        h('button', { type: 'button', disabled: !canReject, onClick: () => decide(false) }, tr('planReviewReject'))));
  };
}
