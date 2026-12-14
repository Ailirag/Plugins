import { randomUUID } from 'node:crypto';
import { clone, text, integer, KINDS, roleInstruction, denial, validateTeam } from './core.js';
import { teamOps, LEGACY_TEAM_UNAVAILABLE } from './legacy-team-api.js';

const output = { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
const block = value => [{ type: 'text', text: value }];
export const OPS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['status', 'spawn', 'message', 'task_create', 'task_update', 'finish'] },
    role: { type: 'string', description: 'Configured worker role to start (spawn, lead only).' },
    target: { type: 'string', description: 'Recipient name (message).' },
    kind: { type: 'string', enum: KINDS },
    content: { type: 'string', description: 'Assignment, message, task details or final verified result.' },
    subject: { type: 'string', description: 'Short title (task_create).' },
    taskId: { type: 'string' }, expectedRevision: { type: 'integer' },
    taskAction: { type: 'string', enum: ['claim', 'release', 'complete', 'reopen', 'reassign'] },
    owner: { type: 'string', description: 'New owner (reassign, lead only).' },
  },
};

export class TeamRuntime {
  constructor(ctx, repository) { this.ctx = ctx; this.repo = repository; this.live = new Map(); this.closed = false; }
  async validateRoutes(input) {
    const team = clone(input);
    for (const member of [team.coordinator, ...team.roles]) {
      const models = await this.ctx.llm.listModels(member.provider);
      if (!models.some(model => model.id === member.model)) throw new Error(`Model is not advertised by ${member.provider}: ${member.model}`);
      const info = await this.ctx.llm.resolveModelInfo(member.provider, member.model);
      const efforts = info.reasoning?.efforts?.map(effort => effort.id) ?? [];
      if (!member.reasoningEffort && efforts.length) {
        member.reasoningEffort = efforts.includes(info.reasoning.defaultEffort) ? info.reasoning.defaultEffort : efforts.includes('medium') ? 'medium' : efforts[0];
      }
      await this.ctx.llm.resolveCallConfig({ provider: member.provider, model: member.model, ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}) });
    }
    return team;
  }
  async recoverMetadata() {
    for (const record of this.repo.list('runs')) {
      if (['starting', 'running', 'finishing', 'stopping'].includes(record.state)) {
        await this.repo.table('runs').put(record.id, { ...record, state: 'interrupted', error: 'Host restarted or plugin reloaded. Automatic run recovery is not yet supported.', endedAt: Date.now() });
      }
    }
  }
  async persist(run) {
    const record = clone({ id: run.id, revisionId: run.revisionId, state: run.state, task: run.task, cwd: run.cwd, createdAt: run.createdAt,
      steps: run.steps, messages: run.messages, result: run.result ?? null, error: run.error ?? null, endedAt: run.endedAt ?? null,
      members: run.members ?? [], tasks: run.tasks ?? [] });
    const work = run.writes.then(() => this.repo.table('runs').put(run.id, record));
    run.writes = work.catch(() => {});
    return work;
  }
  snapshot(run) {
    const teams = teamOps(this.ctx);
    if (run.handle) {
      run.members = teams.listMembers(run.handle.agent).map(member => {
        const live = this.ctx.agents.get(member.id);
        const retained = live ?? [...run.bindings.keys()].filter(bound => bound.id === member.id).at(-1);
        const trace = retained?.session && this.trace ? this.trace.stateOf(retained.session) : null;
        const configured = member.name === 'lead' ? run.team.coordinator : run.team.roles.find(role => role.name === member.name);
        return { ...member, trace, effectiveModel: live?.model.current() ?? trace?.route ?? null, configuredModel: configured ? { provider: configured.provider, model: configured.model } : null };
      });
      run.tasks = teams.listTasks(run.handle.agent);
    }
    return clone({ id: run.id, revisionId: run.revisionId, state: run.state, task: run.task, cwd: run.cwd, steps: run.steps,
      messages: run.messages, members: run.members ?? [], tasks: run.tasks ?? [], result: run.result ?? null, error: run.error ?? null });
  }
  async start(input) {
    if (this.closed) throw new Error('Team runtime is unloading');
    if (this.live.size >= 3) throw new Error('At most three concurrent runs');
    const revision = this.repo.get('revisions', input.revisionId);
    revision.team = validateTeam(revision.team);
    revision.team = await this.validateRoutes(revision.team);
    if (this.closed || this.live.size >= 3) throw new Error('Team runtime unavailable or at capacity');
    const run = { id: `team-studio-${randomUUID()}`, revisionId: revision.id, team: revision.team,
      task: text(input.task, 'task', 24000), cwd: text(input.cwd, 'cwd', 2048), state: 'starting', createdAt: Date.now(),
      steps: 0, messages: [], writes: Promise.resolve(), pending: new Set(), bindings: new Map(), abort: new AbortController(), disposers: [], spawnNames: new Set() };
    this.live.set(run.id, run);
    try {
      await this.persist(run);
      run.abort.signal.throwIfAborted();
      const creation = this.ctx.agents.create({
        sessionId: run.id, agentOptions: { provider: run.team.coordinator.provider, model: run.team.coordinator.model, ...(run.team.coordinator.reasoningEffort ? { reasoningEffort: run.team.coordinator.reasoningEffort } : {}), maxTokens: 8192 },
        meta: { cwd: run.cwd, agentPreset: 'team-studio-readonly' }, signal: run.abort.signal,
        setup: async (agentCtx, agent) => { await this.ctx.agentPresets.mount(agentCtx, 'team-studio-readonly'); this.bind(run, agent, run.team.coordinator); },
      });
      run.creating = creation;
      run.handle = await creation;
      run.creating = null;
      if (run.abort.signal.aborted) throw new Error('Run canceled during creation');
      await this.ctx.workingDirectory.ensure(run.handle.agent);
      run.abort.signal.throwIfAborted();
      run.state = 'running';
      await this.persist(run);
      run.abort.signal.throwIfAborted();
      run.timer = setTimeout(() => { void this.stop(run.id, 'failed', 'Run time limit reached').catch(error => this.ctx.logger.error(error)); }, run.team.limits.timeoutSeconds * 1000);
      run.handle.agent.followup({ content: block(run.task), source: { kind: 'user' } });
      return this.snapshot(run);
    } catch (error) {
      await this.stop(run.id, 'failed', String(error.message ?? error));
      throw error;
    }
  }
  async onCreated(agent) {
    // Fresh/resumed teammates must select their published route AGAIN: the native
    // continuation descriptor currently retains the parent's original route.
    const membership = teamOps(this.ctx).tryMembership(agent);
    const managed = String(agent.id).startsWith('team-studio-') || this.ctx.agentPresets.composedPreset(agent.ctx) === 'team-studio-readonly';
    if (!membership || membership.role === 'lead') {
      if (managed && !this.live.has(agent.id)) throw new Error('Managed team sessions must be started from Team studio; resume is not supported yet');
      return;
    }
    const run = this.live.get(membership.root.id);
    if (!run) {
      // A persisted studio child must never run unguarded after plugin reload.
      if (String(membership.root.id).startsWith('team-studio-')) throw new Error('Team run unavailable; restore is not supported yet');
      return;
    }
    if (!['starting', 'running'].includes(run.state)) throw new Error('Team run is closed');
    const member = run.team.roles.find(role => role.name === membership.name);
    if (!member || !run.spawnNames.has(member.name)) throw new Error('Unpublished role');
    const route = { provider: member.provider, model: member.model, ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}) };
    await this.ctx.llm.resolveCallConfig(route);
    agent.model.select(route);
    this.bind(run, agent, member);
  }
  bind(run, agent, member) {
    if (run.bindings.has(agent)) return;
    run.bindings.set(agent, member);
    const c = agent.ctx;
    const disposers = [];
    disposers.push(c.tools.guard(exec => denial(run, member, exec)));
    const listGlobalSchemas = () => (typeof this.ctx.tools?.schemas === 'function'
      ? this.ctx.tools.schemas()
      : (typeof this.ctx.tools?.getAll === 'function' ? this.ctx.tools.getAll() : []));
    const globalAllowed = listGlobalSchemas().map(schema => schema.name).filter(name => member.tools.includes(name));
    // restrict only accepts known global names; the guard also covers scoped tools.
    if (globalAllowed.length) disposers.push(c.tools.restrict({ allow: globalAllowed }));
    else {
      const globalNames = listGlobalSchemas().map(schema => schema.name);
      if (globalNames.length) disposers.push(c.tools.restrict({ deny: globalNames }));
    }
    disposers.push(c.systemPrompt.section({ name: 'team-studio-role', order: 20, text: roleInstruction(run.team, member), complete: true }));
    disposers.push(c.tools.register({ name: 'team_ops', description: 'Coordinate this team: view members/tasks, start a configured role (lead only), send addressed messages, create/update tasks, or finish the run (lead only). End your turn when awaiting replies; messages wake you.', parameters: OPS_SCHEMA, output,
      execute: async (args, exec) => {
        if (exec.agent !== agent) throw new Error('Agent identity mismatch');
        return this.operate(run, agent, member, args, exec);
      },
    }));
    disposers.push(c.on('agent/pre-step', async (_payload, next) => {
      if (!['starting', 'running'].includes(run.state)) return { kind: 'reject' };
      if (++run.steps > run.team.limits.maxSteps) {
        queueMicrotask(() => { void this.stop(run.id, 'failed', 'Team step limit reached').catch(error => this.ctx.logger.error(error)); });
        return { kind: 'reject' };
      }
      return next();
    }));
    disposers.push(c.on('agent/status', ({ status }) => {
      if (status !== 'idle' || run.state !== 'running' || !this.trace) return;
      const failure = this.trace?.stateOf?.(agent.session)?.error;
      if (failure) queueMicrotask(() => { void this.stop(run.id, 'failed', `${member.name}: ${failure}`).catch(error => this.ctx.logger.error(error)); });
    }));
    run.disposers.push(...disposers);
  }
  async operate(run, agent, member, args, exec) {
    if (!['starting', 'running'].includes(run.state)) throw new Error('Team run is closed');
    const teams = teamOps(this.ctx);
    switch (args.action) {
      case 'status': return { members: this.snapshot(run).members, tasks: teams.listTasks(agent) };
      case 'spawn': {
        if (member.name !== 'lead') throw new Error('Only lead can spawn');
        const role = run.team.roles.find(role => role.name === args.role);
        if (!role) throw new Error('Unknown configured role');
        if (run.spawnNames.has(role.name)) throw new Error('Role already started; message its existing member');
        const assignment = text(args.content, 'assignment', 8000);
        run.spawnNames.add(role.name);
        const operation = teams.spawnTeammate(agent, { name: role.name, description: `${role.name}: ${role.prompt.slice(0, 100)}`, prompt: block(assignment), context: 'fresh', provider: 'spawn', signal: run.abort.signal });
        run.pending.add(operation);
        try { return await operation; } finally { run.pending.delete(operation); }
      }
      case 'message': {
        if (!KINDS.includes(args.kind)) throw new Error('Choose a message kind');
        if (run.messages.length >= run.team.limits.maxMessages) throw new Error('Team message limit reached; report blocker to user');
        const body = text(args.content, 'message', 8000);
        const target = text(args.target, 'target', 32);
        const envelope = `${args.kind}${args.taskId ? ` [${text(args.taskId, 'taskId', 60)}]` : ''}: ${body}`;
        // Reserve budget synchronously so parallel sends cannot exceed the cap.
        const receipt = { from: member.name, target, kind: args.kind, taskId: args.taskId ?? null, content: body, time: Date.now(), status: 'pending' };
        run.messages.push(receipt);
        try {
          const accepted = await teams.sendMessage(agent, { target, content: block(envelope), signal: run.abort.signal });
          receipt.status = 'accepted'; receipt.messageId = accepted.messageId;
          await this.persist(run);
          return accepted;
        } catch (error) { receipt.status = 'failed'; receipt.error = String(error.message ?? error); await this.persist(run); throw error; }
      }
      case 'task_create': return teams.createTask(agent, { subject: text(args.subject, 'subject', 160), description: text(args.content, 'description', 8000) });
      case 'task_update': {
        const taskId = text(args.taskId, 'taskId', 60);
        const expectedRevision = integer(args.expectedRevision, 'expectedRevision', 1, Number.MAX_SAFE_INTEGER);
        if (!['claim', 'release', 'complete', 'reopen', 'reassign'].includes(args.taskAction)) throw new Error('Invalid task action');
        return teams.updateTask(agent, { taskId, expectedRevision, action: args.taskAction, ...(args.owner ? { owner: text(args.owner, 'owner', 32) } : {}) });
      }
      case 'finish': {
        if (member.name !== 'lead') throw new Error('Only lead can finish');
        const tasks = teams.listTasks(agent);
        if (tasks.some(task => task.status !== 'completed')) throw new Error('Complete or resolve pending tasks before finishing');
        if (run.pending.size) throw new Error('Member creation is still in progress');
        run.result = text(args.content, 'result', 24000);
        run.state = 'finishing';
        await this.persist(run);
        exec.concludeTurn();
        // A result message can reach lead before its sender turns idle. Accept a
        // completion intent, then await quiescence OUTSIDE the current tool call.
        // New steps/operations are fenced while final current turns settle.
        void Promise.all([...run.bindings.keys()].map(bound => bound.whenIdle()))
          .then(() => this.stop(run.id, 'completed')).catch(error => this.ctx.logger.error(error));
        return { accepted: true };
      }
      default: throw new Error('Unknown team operation');
    }
  }
  async stop(id, finalState = 'stopped', error) {
    const run = this.live.get(id);
    if (!run) return this.repo.get('runs', id);
    if (run.stopping) return run.stopping;
    run.state = 'stopping';
    if (error) run.error = error;
    run.abort.abort(new Error(error ?? 'Team run stopped'));
    clearTimeout(run.timer);
    run.stopping = (async () => {
      const failures = [];
      try {
        if (run.creating) { try { run.handle = await run.creating; } catch {} }
        if (run.handle) {
          try { this.snapshot(run); } catch (error) { failures.push(String(error)); }
          run.handle.agent.cancel({ kind: 'user' });
          for (const agent of run.bindings.keys()) agent.cancel({ kind: 'parent' });
          await Promise.allSettled([...run.pending]);
          try { await this.ctx.subagents.drainDescendants([run.handle.agent]); } catch (error) { failures.push(String(error)); }
          try { await run.handle.dispose(); } catch (error) { failures.push(String(error)); }
        }
      } finally {
        for (const dispose of run.disposers.reverse()) { try { await dispose(); } catch (error) { failures.push(String(error)); } }
        run.state = failures.length ? 'cleanup_failed' : finalState;
        if (failures.length) run.error = [run.error, ...failures].filter(Boolean).join('\n');
        run.endedAt = Date.now();
        for (const row of run.members ?? []) { row.status = 'inactive'; row.diagnostics = [...(row.diagnostics ?? []), 'Run released']; }
        try { await this.persist(run); } finally { this.live.delete(id); }
      }
      return this.repo.get('runs', id);
    })();
    return run.stopping;
  }
  status(id) { const run = this.live.get(id); return run ? this.snapshot(run) : this.repo.get('runs', id); }
  async close() {
    this.closed = true;
    const results = await Promise.allSettled([...this.live.keys()].map(id => this.stop(id, 'interrupted', 'Plugin unloaded')));
    const failures = results.filter(item => item.status === 'rejected').map(item => item.reason);
    if (failures.length) throw new AggregateError(failures, 'Team runtime cleanup failed');
  }
}
