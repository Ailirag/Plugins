/** DSH 0.2.2-rc.3 removed team creation, messaging and roster from ctx.agentTeams
 * (docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents). Reads degrade to empty;
 * mutations fail loudly instead of half-working. Native runs (agent-teams-studio-v1)
 * never touch this service. */
export const LEGACY_TEAM_UNAVAILABLE =
  'LEGACY_TEAM_API_UNAVAILABLE: this DSH version removed team creation, messaging and roster from ctx.agentTeams. Legacy Agent Teams runs cannot continue here; start a native run instead.';

export function teamOps(ctx) {
  let service = null;
  if (typeof ctx?.get === 'function') {
    try { service = ctx.get('agentTeams') ?? null; } catch {}
  }
  if (!service && ctx) {
    if (typeof ctx.get !== 'function') {
      try { service = ctx.agentTeams ?? null; } catch {}
    } else {
      const desc = Object.getOwnPropertyDescriptor(ctx, 'agentTeams');
      if (desc && 'value' in desc) service = desc.value ?? null;
    }
  }
  const has = (name) => typeof service?.[name] === 'function';
  const refuse = () => {
    throw new Error(LEGACY_TEAM_UNAVAILABLE);
  };
  return {
    canRead: has('listMembers') || has('listTasks'),
    canSend: has('sendMessage'),
    tryMembership: (agent) => (has('tryMembership') ? service.tryMembership(agent) : null),
    listMembers: (agent) => (has('listMembers') ? service.listMembers(agent) : []),
    listTasks: (agent) => (has('listTasks') ? service.listTasks(agent) : []),
    spawnTeammate: (...args) => (has('spawnTeammate') ? service.spawnTeammate(...args) : refuse()),
    sendMessage: (...args) => (has('sendMessage') ? service.sendMessage(...args) : refuse()),
    createTask: (...args) => (has('createTask') ? service.createTask(...args) : refuse()),
    updateTask: (...args) => (has('updateTask') ? service.updateTask(...args) : refuse()),
  };
}
