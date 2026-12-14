import { StudioStore, initialState } from '../../store.js';
import { StudioService } from '../../studio-service.js';
import { validateTeamNext, validateWorkflow } from '../../definitions.js';

function normalizeTeamForStore(team) {
  const copy = structuredClone(team ?? {});
  if (copy.policy?.mode === 'trusted') {
    copy.policy = { ...copy.policy, mode: 'trusted-exec' };
  }
  return validateTeamNext(copy);
}

export function createUnifiedService(t, {
  ctx: customCtx = null,
  teams = [],
  workflows = [],
  roleRunner = null,
  checkRunner = null,
  defaultCwd = process.cwd(),
  sessionFirst = true,
} = {}) {
  const initial = initialState();
  const now = Date.now();

  for (const rec of teams) {
    if (!rec?.id || !rec?.team) continue;
    const team = normalizeTeamForStore(rec.team);
    const revision = Number(rec.revision ?? 1);
    const hasRevSuffix = new RegExp(`-r${revision}$`).test(rec.id);
    const draftId = hasRevSuffix ? (rec.draftId || rec.id.replace(/-r\d+$/, '')) : rec.id;
    const id = hasRevSuffix ? `${draftId}-r${revision}` : `${draftId}-r${revision}`;
    initial.tables.teamRevisions[id] = {
      id,
      draftId,
      revision,
      team,
      publishedAt: rec.publishedAt ?? now,
    };
  }
  for (const rec of workflows) {
    if (!rec?.id || !rec?.workflow) continue;
    const workflow = validateWorkflow(structuredClone(rec.workflow));
    const revision = Number(rec.revision ?? 1);
    const hasRevSuffix = new RegExp(`-r${revision}$`).test(rec.id);
    const draftId = hasRevSuffix ? (rec.draftId || rec.id.replace(/-r\d+$/, '')) : rec.id;
    const id = `${draftId}-r${revision}`;
    initial.tables.workflowRevisions[id] = {
      id,
      draftId,
      revision,
      workflow,
      publishedAt: rec.publishedAt ?? now,
    };
  }

  let persisted = structuredClone(initial);
  const store = new StudioStore({
    global: {
      get: () => structuredClone(persisted),
      set: async (next) => { persisted = structuredClone(next); },
    },
  });

  const hooks = new Map();
  const defaultCtx = {
    root: {},
    on(name, handler) {
      if (!hooks.has(name)) hooks.set(name, new Set());
      hooks.get(name).add(handler);
      return () => hooks.get(name).delete(handler);
    },
    get: () => undefined,
    agentPresets: { composedPreset: () => undefined, mount: async () => {}, list: async () => [] },
    workingDirectory: { defaultDirectory: defaultCwd },
    llm: {
      listProviders: () => [
        { id: 'test', name: 'Test' },
        { id: 'p1', name: 'P1' },
        { id: 'p', name: 'P' },
        { id: 'openai-codex', name: 'OpenAI Codex' },
        { id: 'grandtrade', name: 'GrandTrade' },
      ],
      listModels: async () => [
        { id: 'small', name: 'Small' },
        { id: 'm1', name: 'M1' },
        { id: 'm2', name: 'M2' },
        { id: 'm', name: 'M' },
        { id: 'gpt-6-sol', name: 'GPT-6' },
        { id: 'gpt-6-astra', name: 'GPT-6 Astra' },
        { id: 'yandex-deepseek-flash', name: 'DeepSeek 4.1 Flash' },
      ],
      resolveModelInfo: async () => ({}),
      resolveCallConfig: async (cfg) => cfg,
    },
    logger: { warn() {}, error() {}, info() {} },
  };

  const mergedCtx = customCtx
    ? {
        ...defaultCtx,
        ...customCtx,
        workingDirectory: { ...defaultCtx.workingDirectory, ...(customCtx.workingDirectory ?? {}) },
        llm: { ...defaultCtx.llm, ...(customCtx.llm ?? {}) },
        agentPresets: { ...defaultCtx.agentPresets, ...(customCtx.agentPresets ?? {}) },
        logger: { ...defaultCtx.logger, ...(customCtx.logger ?? {}) },
      }
    : defaultCtx;

  const service = new StudioService(mergedCtx, {
    store,
    trace: null,
    sessionFirst,
    roleRunner,
    checkRunner,
  });

  t?.after?.(async () => {
    await service.close().catch(() => {});
  });

  return {
    store,
    service,
    ctx: mergedCtx,
    async publishTeamRevision(rec) {
      const team = normalizeTeamForStore(rec.team);
      await store._write((state) => {
        state.tables.teamRevisions[rec.id] = {
          id: rec.id,
          draftId: rec.draftId ?? rec.id,
          revision: Number(rec.revision ?? 1),
          team,
          publishedAt: rec.publishedAt ?? Date.now(),
        };
        return state.tables.teamRevisions[rec.id];
      });
      service.emit({});
    },
    async publishWorkflowRevision(rec) {
      const workflow = validateWorkflow(structuredClone(rec.workflow));
      await store._write((state) => {
        state.tables.workflowRevisions[rec.id] = {
          id: rec.id,
          draftId: rec.draftId ?? rec.id,
          revision: Number(rec.revision ?? 1),
          workflow,
          publishedAt: rec.publishedAt ?? Date.now(),
        };
        return state.tables.workflowRevisions[rec.id];
      });
      service.emit({});
    },
  };
}
