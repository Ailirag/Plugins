import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { TeamRepository, validateTeam, clone, text, revisionKey } from './core.js';
import { TeamRuntime } from './runtime.js';
import { wrapProjectionHandle } from './definitions.js';

export const inject = ['storageDomain', 'agentTeams', 'agentPresets', 'agents', 'tools', 'systemPrompt', 'subagents', 'workingDirectory', 'llm', 'webServer', 'connection', 'sessionProjections'];
const roleSchema = z.object({ name: z.string().regex(/^[a-z][a-z0-9-]*$/), provider: z.string().min(1).max(120), model: z.string().min(1).max(200), reasoningEffort: z.string().min(1).max(40).optional(), prompt: z.string().min(1).max(16000), tools: z.array(z.enum(['read', 'glob', 'grep'])).max(3) }).strict();
const teamSchema = z.object({ name: z.string().min(1).max(100), coordinator: roleSchema, roles: z.array(roleSchema).min(1).max(4), limits: z.object({ maxSteps: z.number().int().min(3).max(100), timeoutSeconds: z.number().int().min(30).max(900), maxMessages: z.number().int().min(2).max(100) }).strict() }).strict().refine(value => {
  try { validateTeam(value); return value.coordinator.name === 'lead'; } catch { return false; }
});
const draftSchema = z.object({ id: z.string(), revision: z.number().int().positive(), team: teamSchema, updatedAt: z.number() }).strict();
const revisionSchema = z.object({ id: z.string(), draftId: z.string(), revision: z.number().int().positive(), team: teamSchema, publishedAt: z.number() }).strict();
const runSchema = z.object({ id: z.string(), revisionId: z.string(), state: z.enum(['starting', 'running', 'finishing', 'stopping', 'interrupted', 'failed', 'cleanup_failed', 'stopped', 'completed']), task: z.string(), cwd: z.string(), createdAt: z.number(), steps: z.number().int().nonnegative(), messages: z.array(z.record(z.string(), z.unknown())), members: z.array(z.record(z.string(), z.unknown())), tasks: z.array(z.record(z.string(), z.unknown())), result: z.string().nullable(), error: z.string().nullable(), endedAt: z.number().nullable() }).strict();
const domainSpec = { name: 'team_studio', version: 1, layout: 'per-record', tables: { drafts: { valueSchema: draftSchema }, revisions: { valueSchema: revisionSchema }, runs: { valueSchema: runSchema } } };
const respond = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };

export async function apply(ctx) {
  const domain = await ctx.storageDomain.open(domainSpec);
  const repo = new TeamRepository(domain);
  const runtime = new TeamRuntime(ctx, repo);
  const cleanup = [];
  let closing = false;
  ctx.effect(() => async () => {
    closing = true;
    const failures = [];
    try { await runtime.close(); } catch (error) { failures.push(error); }
    for (const dispose of cleanup.reverse()) { try { await dispose(); } catch (error) { failures.push(error); } }
    try { await domain.close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Team studio cleanup failed');
  });
  const traceSchema = z.object({ lastText: z.string(), error: z.string().nullable(), toolErrors: z.array(z.string()), route: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).nullable() });
  const trace = wrapProjectionHandle(ctx.sessionProjections, 'teamStudioTrace', await ctx.sessionProjections.register({ key: 'teamStudioTrace', stateVersion: 2, stateSchema: traceSchema,
    init: () => ({ lastText: '', error: null, toolErrors: [], route: null }),
    apply(state, event) {
      if (event.type === 'request/header') { const config = event.data.header.config; return { ...state, route: { provider: config.provider, model: config.model, ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) } }; }
      if (event.type === 'assistant/message') return { ...state, lastText: event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').slice(-8000) };
      if (event.type === 'tool/result' && event.data.message.isError) return { ...state, toolErrors: [...state.toolErrors, event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('').slice(0, 1500)].slice(-5) };
      if (event.type === 'turn/end' && ['error', 'max-tokens', 'blocked'].includes(event.data.reason.kind)) return { ...state, error: event.data.reason.kind === 'error' ? JSON.stringify(event.data.reason.error) : event.data.reason.kind };
      return state;
    },
  }));
  runtime.trace = trace;
  cleanup.push(() => trace?.dispose?.());
  await runtime.recoverMetadata();
  cleanup.push(ctx.on('agent/created', async ({ agent }) => { await runtime.onCreated(agent); }));
  cleanup.push(await ctx.agentPresets.register({ id: 'team-studio-readonly', name: 'Команда: безопасный анализ', description: 'Managed read-only team sessions; start from Team studio.', order: 150,
    plugins: [{ name: '@deepseek-ai/dsh-tool-fs', config: { read: true, readImage: false, write: false, edit: false, applyPatch: false } }, { name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } }],
  }));

  async function models() {
    return Promise.all(ctx.llm.listProviders().map(async provider => {
      try { return { ...provider, models: await Promise.all((await ctx.llm.listModels(provider.id)).map(async model => ({ ...model, reasoning: (await ctx.llm.resolveModelInfo(provider.id, model.id)).reasoning ?? null }))) }; }
      catch (error) { return { ...provider, models: [], error: String(error.message ?? error) }; }
    }));
  }
  // Caller authority is supplied by an installed entry point, never by input JSON.
  async function operate(action, input = {}, actor = 'agent') {
    if (closing) throw new Error('Team studio is unloading');
    switch (action) {
      case 'catalog': {
        if (input.clientOnly === true) {
          const modules = ctx.get('clientModules');
          const entry = modules?.graph().entries.find(item => item.id === '@local/dsh-team-studio');
          if (!entry) return { available: false };
          const response = await modules.fetchBundle(new Request(new URL(entry.url, ctx.webServer.getOrigin())));
          const source = await response.text();
          return { available: true, rev: entry.rev, url: entry.url, httpStatus: response.status, localeCleanup: source.includes('ctx.effect(() => ctx.locale.register'), bytes: Buffer.byteLength(source), publicationKeyExample: repo.list('drafts').length ? revisionKey(repo.list('drafts')[0].id, repo.list('drafts')[0].revision) : null };
        }
        return { drafts: repo.list('drafts'), revisions: repo.list('revisions'), runs: repo.list('runs').sort((a, b) => b.createdAt - a.createdAt).slice(0, 30), models: await models(), version: '0.1.0', limitations: ['read-only', 'no automatic resume', 'no prompt assistant yet'] };
      }
      case 'save_draft': return repo.saveDraft(input);
      case 'publish': {
        if (actor !== 'user') throw new Error('USER_ONLY: publish from the Team studio panel');
        const draft = repo.get('drafts', input.id);
        const normalizedTeam = await runtime.validateRoutes(validateTeam(draft.team));
        return repo.publish(input, normalizedTeam);
      }
      case 'start': return runtime.start(input);
      case 'status': return runtime.status(text(input.id, 'run id', 120));
      case 'stop': return runtime.stop(text(input.id, 'run id', 120));
      case 'smoke': {
        // Fixed low-authority diagnostic fixture: models selected from catalogs,
        // no project reads, no user instructions elevated to published policy.
        const catalog = (await models()).flatMap(provider => provider.models.map(model => ({ provider: provider.id, model: model.id })));
        if (!catalog.length) throw new Error('No advertised models');
        const choose = (provider, model) => catalog.find(item => item.provider === provider && item.model === model);
        const lead = (input.leadProvider && choose(input.leadProvider, input.leadModel)) ?? catalog[0];
        const worker = (input.workerProvider && choose(input.workerProvider, input.workerModel)) ?? catalog.find(item => item.provider !== lead.provider || item.model !== lead.model) ?? lead;
        if ((input.leadProvider && !choose(input.leadProvider, input.leadModel)) || (input.workerProvider && !choose(input.workerProvider, input.workerModel))) throw new Error('Smoke model not advertised');
        const id = `smoke-${randomUUID()}`;
        const team = validateTeam({ name: 'Peer-message smoke', coordinator: { ...lead, prompt: 'This is a bounded diagnostic. Start analyst with: compute 6*7 then send question to reviewer: verify 42. Start reviewer with: await analyst question; independently verify it and send result to lead. Create one task to verify the answer, claim it as lead, and complete it after both workers reply. Analyst should also send result to lead. Do not finish while workers run. Final result must mention 42 and confirmed peer communication.', tools: [] }, roles: [
          { name: 'analyst', ...worker, prompt: 'Compute 6*7. Send reviewer a question with the answer. Then send lead your result. Do not use files. Reply to reviewer at most once.', tools: [] },
          { name: 'reviewer', ...worker, prompt: 'When analyst sends the question verify 6*7 independently. Send lead result: 42, and explicitly confirm you received analyst peer message. If no question arrived yet, end this turn without polling.', tools: [] },
        ], limits: { maxSteps: 24, timeoutSeconds: 180, maxMessages: 10 } });
        await repo.table('revisions').put(id, { id, draftId: id, revision: 1, publishedAt: Date.now(), team });
        return runtime.start({ revisionId: id, cwd: ctx.workingDirectory.defaultDirectory, task: 'Execute the peer-message diagnostic described in your role instructions. Use only team_ops. Prove 42 and worker-to-worker receipt. Finish explicitly after tasks and workers settle.' });
      }
      default: throw new Error(`Unknown studio action: ${action}`);
    }
  }

  const tool = { name: 'team_studio', description: 'Manage Team studio drafts and read-only runs: catalog, save_draft, start a published revision, status, stop, or run a bounded peer-message smoke test. Publishing is user-only in the Teams panel. Smoke starts three real model sessions (no file access), maximum 24 steps/180 seconds.',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['catalog', 'save_draft', 'start', 'status', 'stop', 'smoke'] },
      input: { type: 'object', description: 'Action payload: save_draft {id?,expectedRevision,team}; start {revisionId,cwd,task}; status/stop {id}; smoke optional {leadProvider,leadModel,workerProvider,workerModel}.', additionalProperties: true },
    } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args) { try { return { ok: true, value: await operate(args.action, args.input ?? {}, 'agent') }; } catch (error) { return { ok: false, error: String(error.message ?? error) }; } },
  };
  cleanup.push(ctx.tools.register(tool));

  // A same-origin browser-only route. Native admission validates Host/Origin and
  // signed credentials. API peers cannot call the user-only publishing path.
  cleanup.push(ctx.webServer.register({ kind: 'exact', path: '/team-studio/api', async handler(req, res) {
    const admission = ctx.connection.admit(req);
    if ('rejection' in admission) return respond(res, admission.rejection, { error: 'Authentication required' });
    if (admission.peer !== ctx.connection.browserPeer) return respond(res, 403, { error: 'Use the authenticated browser panel' });
    if (req.method !== 'POST') return respond(res, 405, { error: 'POST required' });
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return respond(res, 415, { error: 'JSON required' });
    try {
      let size = 0; const parts = [];
      for await (const chunk of req) { size += chunk.length; if (size > 100000) throw new Error('Payload exceeds 100 KB'); parts.push(chunk); }
      const request = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const value = await operate(request.action, request.input ?? {}, 'user');
      respond(res, 200, { ok: true, value });
    } catch (error) { respond(res, 400, { ok: false, error: String(error.message ?? error) }); }
  } }));
  // Inspection/debugging surface, not an authority-bearing UI facade.
  ctx.provide('teamStudio', { version: '0.1.0', catalog: () => operate('catalog'), status: id => runtime.status(id) });
}
