import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { StudioStore, domainSpec, historyDomainSpec } from './store.js';
import { StudioService } from './studio-service.js';
import { TeamRepository } from './core.js';
import { createBoardExtension, EXTENSION_ID } from './board-extension.js';
import { BUILTIN_PIPELINES, presetIdForDraftId } from './pipeline-recipes.js';
import { evaluateTeamsForTask } from './triage-advisor.js';
import { normalizeGitConfig } from './git-worktree.js';
import { wrapProjectionHandle, workflowHasCheckCommand } from './definitions.js';

export const inject = ['storageDomain', 'agentPresets', 'agents', 'tools', 'systemPrompt', 'subagents', 'workingDirectory', 'llm', 'webServer', 'connection', 'sessionProjections', 'fs'];
// Open the previous domain with its permissive historical record shapes only for
// bounded migration/read-only history. New code never writes into legacy data.
const legacySpec = { name: 'team_studio', version: 1, layout: 'per-record', tables: {
  drafts: { valueSchema: z.object({ id: z.string(), revision: z.number(), team: z.unknown(), updatedAt: z.number() }).passthrough() },
  revisions: { valueSchema: z.object({ id: z.string(), draftId: z.string(), revision: z.number(), team: z.unknown(), publishedAt: z.number() }).passthrough() },
  runs: { valueSchema: z.object({ id: z.string(), state: z.string() }).passthrough() },
} };
const reply = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
const TOOL_ACTIONS = ['catalog', 'save_draft', 'save_workflow', 'validate_workflow', 'save_item', 'move_item', 'start_item', 'run_status', 'pause_run', 'resume_run', 'stop_run', 'artifacts', 'artifact_get', 'send_run_message', 'assistant_status', 'legacy_status', 'self_test'];
export async function apply(ctx, config = {}) {
  const cleanups = []; const domains = []; let service; let unloading = false;
  ctx.effect(() => async () => {
    unloading = true; const failures = [];
    if (service) { try { await service.close(); } catch (error) { failures.push(error); } }
    for (const dispose of cleanups.reverse()) { try { await dispose(); } catch (error) { failures.push(error); } }
    for (const domain of domains.reverse()) { try { await domain.close(); } catch (error) { failures.push(error); } }
    if (failures.length) throw new AggregateError(failures, 'Team studio shutdown/recovery required');
  });
  const domain = await ctx.storageDomain.open(domainSpec); domains.push(domain);
  const historyDomain = await ctx.storageDomain.open(historyDomainSpec); domains.push(historyDomain);
  const legacyDomain = await ctx.storageDomain.open(legacySpec); domains.push(legacyDomain);
  const traceSchema = z.object({ lastText: z.string(), error: z.string().nullable(), route: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).nullable() });
  const trace = wrapProjectionHandle(ctx.sessionProjections, 'teamStudioNextTrace', await ctx.sessionProjections.register({ key: 'teamStudioNextTrace', stateVersion: 1, stateSchema: traceSchema,
    init: () => ({ lastText: '', error: null, route: null }),
    apply(state, event) {
      if (event.type === 'request/header') { const config = event.data.header.config; return { ...state, route: { provider: config.provider, model: config.model, ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) } }; }
      if (event.type === 'assistant/message') return { ...state, lastText: event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').slice(-8000) };
      if (event.type === 'turn/end' && ['error', 'max-tokens', 'blocked'].includes(event.data.reason.kind)) return { ...state, error: event.data.reason.kind === 'error' ? JSON.stringify(event.data.reason.error) : event.data.reason.kind };
      return state;
    },
  }));
  cleanups.push(() => trace?.dispose?.());
  cleanups.push(await ctx.agentPresets.register({ id: 'team-studio-managed', name: 'Team studio: управляемое исполнение', description: 'Internal policy-scoped team/role sessions. Start from Team studio or the chat task control.', order: 150, plugins: [] }));
  cleanups.push(await ctx.agentPresets.register({ id: 'studio-native-managed', name: 'Team studio: нативное управляемое исполнение', description: 'Internal analysis-only native team actors; never start this preset directly.', order: 151, plugins: [] }));
  service = await new StudioService(ctx, { store: new StudioStore(domain, { historyDomain }), trace, legacy: new TeamRepository(legacyDomain), sessionFirst: true }).initialize();
  cleanups.push(ctx.tools.register({ name: 'team_studio', description: 'Manage reusable team/workflow drafts and work items, start published tasks, inspect runs/artifacts, pause/resume/stop, and message a coordinator. Catalog includes bounded definitions and current board state. Publication, human approvals, acceptance, process-command confirmation and assistant application are user-only in the UI. self_test starts fixed read-only diagnostics with real model calls: default peer test is bounded to 40 steps/180 seconds; kind=assistant tests proposal generation (10 steps/300 seconds). It cannot publish caller-supplied prompts or permissions.',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'string', enum: TOOL_ACTIONS }, input: { type: 'object', additionalProperties: true, description: 'Action payload. Draft save: {id?,expectedRevision,team|workflow}; item save: {id?,expectedRevision,item:{title,description,criteria,cwd,teamRevisionId?,workflowRevisionId?,priority?,context?}}; start_item:{id,expectedRevision,idempotencyKey?}; run controls:{id}; run_status:{id,summary?:true} (prefer summary for bounded status/evidence without replaying full context); artifact_get:{id}; messages:{id,content,target?}.' } } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) { try {
      if (unloading) throw new Error('Plugin unloading');
      return { ok: true, value: await service.agentOperate(args.action, args.input ?? {}, exec.agent) };
    } catch (error) { return { ok: false, error: String(error.message ?? error) }; } },
  }));
  let activeBoardExtension = null;
  const mountTaskBoard = (boardCtx, boardSvc) => {
    if (!boardSvc?.registerExtension || unloading || activeBoardExtension) return null;
    const ext = createBoardExtension({ ctx: boardCtx, tools: ctx.tools, service, taskBoard: boardSvc, routeFallback: config?.routeFallback });
    activeBoardExtension = ext;
    const dispose = boardSvc.registerExtension(ext);
    return () => {
      if (activeBoardExtension === ext) activeBoardExtension = null;
      return dispose?.();
    };
  };
  const existingBoard = ctx.get?.('taskBoard');
  if (existingBoard?.registerExtension) {
    const unsubBoard = mountTaskBoard(ctx, existingBoard);
    if (unsubBoard) cleanups.push(unsubBoard);
  } else if (typeof ctx.inject === 'function') {
    const scope = ctx.inject(['taskBoard'], (inner) => {
      const boardSvc = inner.taskBoard ?? inner.get?.('taskBoard');
      const unsubBoard = mountTaskBoard(inner, boardSvc);
      if (unsubBoard) inner.effect?.(() => unsubBoard);
    });
    if (scope) cleanups.push(() => (typeof scope === 'function' ? scope() : scope?.dispose?.()));
  }

  const resolveSessionWorkspace = (sessionId = '') => {
    const registry = ctx.get?.('workspaceRegistry');
    const list = [...(registry?.list?.() ?? [])]
      .sort((a, b) => String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? '')));
    const trimmedSessionId = String(sessionId ?? '').trim();
    let matched = trimmedSessionId
      ? list.find((ws) => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(trimmedSessionId))
      : null;
    if (!matched && trimmedSessionId) {
      const agent = ctx.get?.('agents')?.get?.(trimmedSessionId);
      const agentCwd = agent?.cwd ?? agent?.meta?.cwd;
      if (agentCwd) {
        matched = list.find((ws) => ws?.path === agentCwd) ?? { id: null, path: agentCwd, title: path.basename(agentCwd) };
      }
    }
    if (!matched && list.length > 0) {
      matched = list[0];
    }
    const fallbackCwd = ctx.workingDirectory?.defaultDirectory ?? '';
    return {
      workspaceId: matched?.id ?? null,
      cwd: matched?.path ?? fallbackCwd,
      title: matched?.title ?? (fallbackCwd ? path.basename(fallbackCwd) : ''),
      workspaces: service?.listWorkspaces?.() ?? list.map((ws) => ({ id: ws.id, path: ws.path, title: ws.title, source: 'workspace' })),
      directoryPickerKind: service?.directoryPickerKind?.() ?? null,
    };
  };

  const readCardArtifact = async (input) => {
    const cardId = String(input?.cardId ?? '').trim();
    const rel = String(input?.relativePath ?? '').trim();
    if (!rel) throw new Error('relativePath is required');
    const roots = [];
    let matchedDescriptor = null;
    if (cardId) {
      const task = ctx.get?.('taskBoard')?.snapshot?.()?.tasks?.find((t) => t.id === cardId);
      const ext = task?.integrations?.[EXTENSION_ID] ?? {};
      matchedDescriptor = Array.isArray(ext.artifacts) ? ext.artifacts.find((a) => a?.relativePath === rel) : null;
      if (ext.run?.git?.worktreePath) roots.push(ext.run.git.worktreePath);
      if (ext.git?.repoRoot) roots.push(ext.git.repoRoot);
      if (ext.run?.git?.repoRoot) roots.push(ext.run.git.repoRoot);
      if (ext.cwd) roots.push(ext.cwd);
      if (task?.workspaceId) {
        const wsPath = ctx.get?.('workspaceRegistry')?.list?.().find((w) => w.id === task.workspaceId)?.path ?? '';
        if (wsPath) roots.push(wsPath);
      }
    }
    if (input?.cwd) roots.push(String(input.cwd).trim());
    if (ctx.workingDirectory?.defaultDirectory) roots.push(ctx.workingDirectory.defaultDirectory);
    const uniqueRoots = [...new Set(roots.filter(Boolean))];
    if (uniqueRoots.length === 0) throw new Error('Working folder cannot be resolved');

    let lastErr = null;
    for (const baseCwd of uniqueRoots) {
      const cardsRoot = path.resolve(baseCwd, '.dsh', 'cards');
      const resolved = path.resolve(baseCwd, rel);
      const relativeToRoot = path.relative(cardsRoot, resolved);
      if (!relativeToRoot || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
        throw new Error('Invalid artifact path');
      }
      try {
        const content = await readFile(resolved, 'utf8');
        return { relativePath: rel, content: content.slice(0, 120000) };
      } catch (err) {
        lastErr = err;
      }
    }
    const artId = input?.artifactId || matchedDescriptor?.id;
    if (artId && matchedDescriptor?.persisted !== false && typeof service?.store?.getArtifact === 'function') {
      try {
        const rec = service.store.getArtifact(artId);
        if (rec?.content !== undefined) {
          return { relativePath: rel, content: String(rec.content).slice(0, 120000), fromStore: true };
        }
      } catch {}
    }
    throw lastErr ?? new Error('Artifact file not found');
  };

  /** User-initiated "send to board": the chat dock creates a task-board card
   * directly in the official Task Board ledger using Extension API v1. */
  const createCard = async (input) => {
    const board = ctx.get('taskBoard');
    if (!board?.apply) throw new Error('Task board is not available in this profile');
    const registry = ctx.get('workspaceRegistry');
    if (!registry?.create) throw new Error('Workspace registry is not available in this profile');
    const workspaceInfo = resolveSessionWorkspace(input?.sessionId);
    const wsFromId = input?.workspaceId ? (registry.list?.() ?? []).find((w) => w.id === input.workspaceId)?.path : '';
    const cwd = String(input?.cwd ?? input?.repoRoot ?? (wsFromId || workspaceInfo.cwd || '')).trim();
    if (cwd === '') throw new Error('Working folder is required');
    const rawGit = input?.git && typeof input.git === 'object'
      ? input.git
      : (input?.worktree !== undefined || input?.repoRoot || input?.baseRef || input?.branch || input?.worktreeBaseDir)
        ? {
            enabled: input?.worktree !== undefined ? Boolean(input.worktree) : Boolean(input?.repoRoot || input?.baseRef || input?.branch),
            repoRoot: input?.repoRoot,
            baseRef: input?.baseRef,
            branch: input?.branch,
            worktreeBaseDir: input?.worktreeBaseDir,
            autoCommit: input?.autoCommit,
            cleanupOnDone: input?.cleanupOnDone,
          }
        : null;
    const normalizedGit = rawGit ? normalizeGitConfig(rawGit, cwd) : null;
    const wsRoot = normalizedGit?.repoRoot || cwd;
    const revisionId = String(input?.teamRevisionId ?? '').trim();
    const revision = revisionId === '' ? null : service.store.get('teamRevisions', revisionId);
    if (revisionId !== '' && !revision) throw new Error(`Unknown team revision: ${revisionId}`);
    const workspace = await registry.create(wsRoot, wsRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? 'project');
    const taskText = String(input?.task ?? '').trim();
    const explicitTitle = String(input?.title ?? '').trim();
    const title = (explicitTitle || taskText.split(/\r?\n/)[0] || '').trim().slice(0, 160) || 'Задача из чата';
    const criteria = String(input?.criteria ?? '').trim().slice(0, 4000);
    const initialStatus = input?.status === 'backlog' ? 'backlog' : 'todo';
    const pendingTeamDraftId = !revisionId && input?.pendingTeamDraftId ? String(input.pendingTeamDraftId).trim() : '';
    const existingCardId = String(input?.cardId ?? '').trim();
    const integrationPayload = {
      ...(revisionId ? { teamRevisionId: revisionId } : {}),
      ...(pendingTeamDraftId ? { pendingTeamDraftId } : {}),
      pipelineId: String(input?.pipelineId ?? 'preset:quick').trim() || 'preset:quick',
      ...(input?.stageRoles && typeof input.stageRoles === 'object' ? { stageRoles: input.stageRoles } : {}),
      ...(criteria ? { criteria } : {}),
      criteriaVisibility: input?.criteriaVisibility === 'all' ? 'all' : 'lead_only',
      policy: input?.policy === 'auto' ? 'auto' : 'review',
      maxReworkRounds: Math.max(0, Math.min(Number(input?.maxReworkRounds ?? 2) || 2, 5)),
      memoryMode: input?.memory === 'off' ? 'off' : 'inject',
      autoStartOnTodo: input?.autoStartOnTodo !== false,
      dependsOn: Array.isArray(input?.dependsOn) ? input.dependsOn : [],
      ...(input?.triage && typeof input.triage === 'object' ? { triage: input.triage } : {}),
      ...(input?.requireTriage !== undefined ? { requireTriage: Boolean(input.requireTriage) } : {}),
      cwd: wsRoot,
      ...(normalizedGit ? { git: normalizedGit } : {}),
    };
    const existingCard = existingCardId
      ? (board.snapshot?.()?.tasks ?? []).find((t) => t.id === existingCardId)
      : null;
    if (
      existingCard &&
      !existingCard.archivedAt &&
      (existingCard.executions?.length ?? 0) === 0 &&
      ['backlog', 'todo'].includes(existingCard.status) &&
      !existingCard.integrations?.[EXTENSION_ID]?.run?.active
    ) {
      await board.apply(
        `chat-card-update:${existingCardId}:${Date.now()}`,
        {
          kind: 'update',
          taskId: existingCardId,
          patch: {
            title,
            description: taskText,
            prompt: taskText,
            workspaceId: workspace.id,
          },
        },
        EXTENSION_ID,
      );
      await activeBoardExtension?.handleAction?.({
        action: 'configure',
        taskId: existingCardId,
        payload: {
          ...integrationPayload,
          ...(input?.git === null || rawGit !== null ? { git: normalizedGit } : {}),
          teamRevisionId: revisionId,
          pendingTeamDraftId: revisionId ? null : (pendingTeamDraftId || null),
        },
      });
      if (existingCard.status !== initialStatus) {
        await board.apply(
          `chat-card-move:${existingCardId}:${Date.now()}`,
          { kind: 'move', taskId: existingCardId, status: initialStatus },
          EXTENSION_ID,
        );
      }
      if (initialStatus === 'todo' && revisionId !== '') {
        void activeBoardExtension?.reconcileTask?.(existingCardId);
      }
      return {
        cardId: existingCardId,
        updated: true,
        title,
        status: initialStatus,
        team: revisionId || null,
        pendingTeamDraftId: pendingTeamDraftId || null,
        pipelineId: integrationPayload.pipelineId,
        policy: integrationPayload.policy,
        cwd: wsRoot,
        ...(normalizedGit ? { git: normalizedGit } : {}),
      };
    }

    const id = `card-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    await board.apply(
      `chat-card:${id}`,
      {
        kind: 'create',
        id,
        input: {
          title,
          description: taskText,
          prompt: taskText,
          status: initialStatus,
          workspaceId: workspace.id,
          integrations: { [EXTENSION_ID]: integrationPayload },
        },
      },
      EXTENSION_ID,
    );
    if (initialStatus === 'todo' && revisionId !== '') {
      void activeBoardExtension?.reconcileTask?.(id);
    }
    return {
      cardId: id,
      title,
      status: initialStatus,
      team: revisionId || null,
      pendingTeamDraftId: pendingTeamDraftId || null,
      pipelineId: integrationPayload.pipelineId,
      policy: integrationPayload.policy,
      cwd: wsRoot,
      ...(normalizedGit ? { git: normalizedGit } : {}),
    };
  };

  const sessionLinksFile = () => path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'team-studio-links.json');
  const readSessionLinks = () => {
    try { return JSON.parse(readFileSync(sessionLinksFile(), 'utf8')) ?? {}; } catch { return {}; }
  };
  const writeSessionLinks = (links) => {
    try {
      const target = sessionLinksFile();
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(links, null, 2), 'utf8');
    } catch {
      // Link cache must never break card creation.
    }
  };
  try {
    cleanups.push(ctx.tools.register({
      name: 'board_intake',
      description: 'Put the current session on the Task Board as a native Team Studio card (optionally specifying published team, stage pipeline, criteria, dependencies and auto-accept), inspect/link the card for this session, or list available published teams and pipelines. Never publishes definitions or approves human gates.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['create', 'open', 'link', 'teams', 'recommend'], description: 'create: create a native board card for this session; open: inspect linked card; link: bind session to existing card; teams: list published teams and stage pipelines; recommend: evaluate task requirements and recommend a matching team/pipeline or draft proposal.' },
          title: { type: 'string', description: 'Card title (create). Defaults to first line of prompt or session title.' },
          prompt: { type: 'string', description: 'Task instructions (create). Defaults to latest user message.' },
          team: { type: 'string', description: 'Published team revision ID or exact team name (create).' },
          pipelineId: { type: 'string', description: 'Builtin preset id (preset:quick, preset:feature, preset:council) or published workflow revision ID.' },
          criteria: { type: 'string', description: 'Acceptance criteria for the card (create).' },
          dependsOn: { type: 'array', items: { type: 'string' }, description: 'Card IDs that must be Done before this card auto-starts (create).' },
          auto: { type: 'boolean', description: 'True for lead auto-accept, false for human review before Done (create).' },
          status: { type: 'string', enum: ['todo', 'backlog'], description: 'Initial board column: todo (default) or backlog.' },
          cwd: { type: 'string', description: 'Optional project / Git repository root path (create). Defaults to session working directory.' },
          worktree: { type: 'boolean', description: 'Run this card in an isolated Git worktree branch so multiple cards can execute in parallel on the same repository (create).' },
          baseRef: { type: 'string', description: 'Base Git branch/commit to branch from when worktree is enabled, e.g. main (create).' },
          branch: { type: 'string', description: 'Optional explicit Git branch name for the card worktree; auto-generated if omitted (create).' },
          taskId: { type: 'string', description: 'Existing card ID (open/link).' },
        },
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        if (unloading) return { ok: false, error: 'PLUGIN_UNLOADING' };
        if (!ctx.get?.('taskBoard')) {
          return { ok: false, error: 'TASK_BOARD_UNAVAILABLE: Task board is not available in this profile' };
        }
        const agent = exec?.agent;
        const sessionId = String(agent?.session?.id ?? '').trim();
        const links = readSessionLinks();
        const publishedTeams = service.store.list('teamRevisions').filter((t) => !t.archived).sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));

        if (args.action === 'teams') {
          const publishedWorkflows = service.store.list('workflowRevisions')
            .filter((w) => !w.archived && !presetIdForDraftId(w.draftId) && w.draftId !== 'builtin-self-test-flow')
            .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));
          return {
            ok: true,
            teams: publishedTeams.map((rev) => ({
              id: rev.id,
              revision: Number(rev.revision ?? 1),
              name: rev.team?.name ?? rev.id,
              policyMode: rev.team?.policy?.mode ?? 'analysis',
              coordinatorMode: rev.team?.coordinatorMode ?? 'gatekeeper',
              ...(rev.team?.defaultPipelineId ? { defaultPipelineId: rev.team.defaultPipelineId } : {}),
              roles: (rev.team?.roles ?? []).map((role) => role.name),
            })),
            pipelines: [
              ...BUILTIN_PIPELINES.map((p) => ({ id: p.id, name: p.name, builtin: true })),
              ...publishedWorkflows.map((w) => ({ id: w.id, name: w.workflow?.name ?? w.id, builtin: false })),
            ],
          };
        }

        if (args.action === 'recommend') {
          const publishedWorkflows = service.store.list('workflowRevisions')
            .filter((w) => !w.archived && !presetIdForDraftId(w.draftId) && w.draftId !== 'builtin-self-test-flow')
            .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));
          const pipelines = [
            ...BUILTIN_PIPELINES,
            ...publishedWorkflows.map((w) => ({ id: w.id, name: w.workflow?.name ?? w.id, description: w.workflow?.description ?? '' })),
          ];
          const models = await service.models();
          return {
            ok: true,
            ...evaluateTeamsForTask({
              title: args.title ?? '',
              task: args.prompt ?? '',
              criteria: args.criteria ?? '',
              teams: publishedTeams,
              pipelines,
              models,
            }),
          };
        }

        if (args.action === 'create') {
          let sessionCwd = '';
          try {
            const stateDir = ctx.sessionProjections?.stateOf?.(agent?.session, 'workingDirectory');
            if (typeof stateDir === 'string' && stateDir.trim()) sessionCwd = stateDir.trim();
          } catch {}
          if (!sessionCwd && typeof agent?.session?.identity?.cwd === 'string') sessionCwd = agent.session.identity.cwd.trim();
          if (!sessionCwd) sessionCwd = resolveSessionWorkspace(sessionId).cwd;
          const requestedCwd = typeof args.cwd === 'string' ? args.cwd.trim() : '';
          const cwd = requestedCwd
            ? (path.isAbsolute(requestedCwd) ? path.resolve(requestedCwd) : (sessionCwd ? path.resolve(sessionCwd, requestedCwd) : ''))
            : sessionCwd;
          if (!cwd) return { ok: false, error: 'WORKING_DIRECTORY_UNAVAILABLE: start the session in a project folder' };
          if (requestedCwd && sessionCwd) {
            const norm = (p) => {
              const resolved = path.resolve(p);
              return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
            };
            const rel = path.relative(norm(sessionCwd), norm(cwd));
            if (rel.startsWith('..') || path.isAbsolute(rel)) {
              return { ok: false, error: 'CWD_OUTSIDE_SESSION_ROOT: board_intake cannot target a directory outside the active session workspace' };
            }
          }

          let teamRevisionId = '';
          let matchedTeam = null;
          const requestedTeam = String(args.team ?? '').trim();
          if (requestedTeam) {
            matchedTeam =
              publishedTeams.find((rev) => rev.id === requestedTeam) ??
              publishedTeams.find((rev) => String(rev.team?.name ?? '').trim().toLowerCase() === requestedTeam.toLowerCase());
            if (!matchedTeam) return { ok: false, error: `UNKNOWN_PUBLISHED_TEAM: ${requestedTeam}` };
            teamRevisionId = matchedTeam.id;
          }
          const targetPipelineId = String(args.pipelineId ?? (matchedTeam?.team?.defaultPipelineId || 'preset:quick')).trim() || 'preset:quick';
          const targetWfRev = !targetPipelineId.startsWith('preset:')
            ? service.store.table('workflowRevisions').get(targetPipelineId)
            : null;
          const requiresUserStart = Boolean(
            (matchedTeam && matchedTeam.team?.policy?.mode !== 'analysis') ||
            (targetWfRev?.workflow && workflowHasCheckCommand(targetWfRev.workflow)),
          );
          const safeStatus = requiresUserStart ? 'backlog' : (args.status === 'backlog' ? 'backlog' : 'todo');

          let promptText = String(args.prompt ?? '').trim();
          if (!promptText) {
            try {
              const outline = ctx.sessionProjections?.stateOf?.(agent?.session, 'turnOutline');
              promptText = String(outline?.turns?.at(-1)?.prompt ?? '').trim();
            } catch {}
          }
          let title = String(args.title ?? '').trim();
          if (!title) {
            try { title = String(ctx.sessionProjections?.stateOf?.(agent?.session, 'title') ?? '').trim(); } catch {}
          }
          const created = await createCard({
            sessionId,
            cwd,
            title: title || undefined,
            task: promptText || title || 'Задача из сессии',
            criteria: args.criteria ?? '',
            teamRevisionId,
            pipelineId: targetPipelineId,
            policy: requiresUserStart ? 'review' : (args.auto === true ? 'auto' : 'review'),
            status: safeStatus,
            autoStartOnTodo: !requiresUserStart,
            dependsOn: Array.isArray(args.dependsOn) ? args.dependsOn : [],
            ...(args.worktree !== undefined ? { worktree: Boolean(args.worktree) } : {}),
            ...(args.baseRef ? { baseRef: String(args.baseRef) } : {}),
            ...(args.branch ? { branch: String(args.branch) } : {}),
          });
          if (sessionId) {
            links[sessionId] = created.cardId;
            writeSessionLinks(links);
          }
          return {
            ok: true,
            ...created,
            ...(requiresUserStart ? { userStartRequired: true } : {}),
          };
        }

        const cardId = String(args.taskId ?? (sessionId ? links[sessionId] : '') ?? '').trim();
        if (!cardId) return { ok: false, error: 'NO_CARD_LINK: pass taskId or create a card first' };
        const boardTasks = ctx.get?.('taskBoard')?.snapshot?.()?.tasks ?? [];
        const card = boardTasks.find((item) => item.id === cardId);
        if (!card) return { ok: false, error: `CARD_NOT_FOUND: ${cardId}` };
        if (args.action === 'link') {
          if (!sessionId) return { ok: false, error: 'SESSION_UNAVAILABLE' };
          links[sessionId] = cardId;
          writeSessionLinks(links);
          return { ok: true, cardId, linked: true };
        }
        const ext = card.integrations?.[EXTENSION_ID] ?? {};
        return {
          ok: true,
          cardId: card.id,
          title: card.title,
          status: card.status,
          phase: ext.run?.phase ?? null,
          cwd: ext.git?.repoRoot || ext.cwd || null,
          git: ext.run?.git ?? ext.git ?? null,
          summary: ext.summary ?? null,
          artifacts: ext.run?.artifacts ?? [],
          description: String(card.description ?? '').slice(0, 4000),
        };
      },
    }));
  } catch (error) {
    ctx.logger?.warn?.(`board_intake registration skipped: ${String(error?.message ?? error)}`);
  }

  const admit = (req, res, peer) => {
    if (peer !== undefined && peer !== null) return true;
    try {
      const admission = ctx.connection?.admit?.(req);
      if (!admission) return true;
      if ('rejection' in admission) { reply(res, admission.rejection, { ok: false, error: 'Authentication required' }); return false; }
      if (ctx.connection?.browserPeer !== undefined && admission.peer !== ctx.connection.browserPeer) { reply(res, 403, { ok: false, error: 'Use the authenticated browser interface' }); return false; }
    } catch { return true; }
    return true;
  };
  cleanups.push(ctx.webServer.register({ kind: 'exact', path: '/team-studio/api', auth: 'required', async handler(req, res, peer) {
    if (!admit(req, res, peer)) return;
    if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST required' });
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return reply(res, 415, { ok: false, error: 'JSON required' });
    try {
      const parts = []; let length = 0;
      for await (const chunk of req) { length += chunk.length; if (length > 250000) throw new Error('Request exceeds 250 KB'); parts.push(chunk); }
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('INVALID_INPUT: JSON request body must be an object with { action, input? }');
      }
      const { action, input } = body;
      if (typeof action !== 'string' || !action.trim()) {
        throw new Error('INVALID_INPUT: missing or invalid required field "action"');
      }
      if (action === 'session_workspace') { reply(res, 200, { ok: true, value: resolveSessionWorkspace(input?.sessionId) }); return; }
      if (action === 'pick_directory') {
        const cap = ctx.get?.('directoryPicker')?.capability?.();
        if (cap?.kind !== 'native' || typeof cap.pick !== 'function') throw new Error('Native directory picker is not available');
        const abort = new AbortController();
        req.on('close', () => { if (!res.writableEnded) abort.abort(); });
        const picked = await cap.pick(abort.signal);
        if (!picked) { reply(res, 200, { ok: true, value: { picked: null } }); return; }
        let ws = null;
        try { ws = await ctx.get?.('workspaceRegistry')?.create?.(picked, path.basename(picked) || 'project'); } catch {}
        reply(res, 200, { ok: true, value: { picked, title: ws?.title ?? (path.basename(picked) || picked), workspaces: service.listWorkspaces() } });
        return;
      }
      if (action === 'browse_directory') {
        const cap = ctx.get?.('directoryPicker')?.capability?.();
        if (cap?.kind !== 'browse' || typeof cap.list !== 'function') throw new Error('Browse directory picker is not available');
        const listing = await cap.list(input?.path ? String(input.path) : undefined);
        reply(res, 200, { ok: true, value: listing });
        return;
      }
      if (action === 'card_artifact_read') { reply(res, 200, { ok: true, value: await readCardArtifact(input ?? {}) }); return; }
      if (action === 'card_create') { reply(res, 200, { ok: true, value: await createCard(input ?? {}) }); return; }
      reply(res, 200, { ok: true, value: await service.operate(action, input ?? {}, 'user') });
    } catch (error) {
      if (Array.isArray(error?.issues) && error.issues.length > 0) {
        const issues = error.issues.slice(0, 12).map((issue) => ({
          code: String(issue?.code ?? 'invalid'),
          path: Array.isArray(issue?.path) ? issue.path.map((p) => String(p)) : [],
          message: String(issue?.message ?? 'Invalid value'),
          ...(issue?.minimum !== undefined ? { minimum: issue.minimum } : {}),
          ...(issue?.maximum !== undefined ? { maximum: issue.maximum } : {}),
          ...(issue?.origin !== undefined ? { origin: issue.origin } : {}),
        }));
        const humanIssueMsg = (issue) => {
          const msg = String(issue.message ?? '');
          if (issue.code === 'too_small' && issue.origin === 'string' && issue.minimum === 1) return 'must not be empty';
          if (issue.code === 'too_small' && issue.origin === 'array' && issue.minimum !== undefined) return `at least ${issue.minimum} item(s)`;
          if (issue.code === 'too_small' && issue.minimum !== undefined) return `at least ${issue.minimum}`;
          if (issue.code === 'too_big' && issue.origin === 'string' && issue.maximum !== undefined) return `at most ${issue.maximum} characters`;
          if (issue.code === 'too_big' && issue.maximum !== undefined) return `at most ${issue.maximum}`;
          return msg;
        };
        const summary = issues
          .map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${humanIssueMsg(i)}`)
          .slice(0, 4)
          .join('; ');
        reply(res, 400, { ok: false, error: summary || 'Validation failed', code: 'VALIDATION_ERROR', issues });
        return;
      }
      reply(res, 400, { ok: false, error: String(error.message ?? error) });
    }
  } }));
  const streams = new Set();
  const streamCleanups = new Set();
  let sseSeq = 0;
  cleanups.push(() => {
    for (const cleanup of [...streamCleanups]) { try { cleanup(); } catch {} }
    streamCleanups.clear();
    for (const stream of streams) { try { stream.end(); } catch {} }
    streams.clear();
  });
  cleanups.push(ctx.webServer.register({ kind: 'exact', path: '/team-studio/events', auth: 'required', async handler(req, res, peer) {
    if (!admit(req, res, peer)) return;
    if (req.method !== 'GET') return reply(res, 405, { error: 'GET required' });
    if (streams.size >= 32) return reply(res, 429, { error: 'Too many event subscribers' });
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 1500\n: Team studio events\n\n');
    streams.add(res);
    let pending = null; let blocked = false; let closed = false;
    const send = event => {
      if (closed || res.destroyed || res.writableEnded) return;
      if (blocked) { pending = event; return; }
      const id = ++sseSeq;
      blocked = !res.write(`id: ${id}\nevent: studio-change\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const onDrain = () => { blocked = false; if (pending) { const value = pending; pending = null; send(value); } };
    res.on('drain', onDrain);
    const unsubscribe = service.subscribe(send);
    const heartbeat = setInterval(() => {
      if (closed || res.destroyed || res.writableEnded || blocked) return;
      try { res.write(': keepalive\n\n'); } catch {}
    }, 25000);
    heartbeat.unref?.();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      res.removeListener('drain', onDrain);
      res.removeListener('close', cleanup);
      res.removeListener('error', cleanup);
      streams.delete(res);
      streamCleanups.delete(cleanup);
    };
    streamCleanups.add(cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  } }));
  ctx.provide('teamStudio', { version: '0.2.6', status: id => service.status(id), diagnostics: () => ({ ...service.diagnostics(), eventSubscribers: streams.size }),
    /** Narrow in-process seam for the task-board bridge: a card may prepare and
     * start a published item, never publish, approve or accept one. */
    cardOperate: async (action, input = {}) => {
      if (!['save_item', 'start_item', 'run_status', 'stop_run', 'catalog', 'team_revision'].includes(action)) throw new Error('CARD_BRIDGE_ACTION_DENIED');
      if (action === 'team_revision') return service.publishedTeamRevision(input.id);
      return service.operate(action, input, 'agent');
    } });
}
