/**
 * Tool definitions visible to one Agent.
 *
 * DSH 0.3 exposes registry entries through `getAll(agent)`; DSH 0.2 exposed
 * schemas through `schemas(agent)`. Prefer the host plugin's injected tools
 * service: an Agent's own context can still be settling while its creation
 * event is being dispatched.
 */
export function agentToolDefinitions(agent, tools = agent?.ctx?.tools) {
  if (typeof tools?.getAll === 'function') return tools.getAll(agent);
  if (typeof tools?.schemas === 'function') return tools.schemas(agent);
  throw new Error('Agent tool registry is unavailable');
}

export function agentToolNames(agent, tools) {
  return agentToolDefinitions(agent, tools).map(tool => tool.name);
}

/**
 * Wait for DSH 0.3 to install the Agent-scoped tool registry root.
 *
 * A fresh Agent can announce itself before that root is readable. Only the
 * explicit unavailable-registry condition is retried; a host without a tools
 * service still fails immediately. The bounded wait prevents a transient
 * startup window from turning root initialization into a failed session.
 */
export async function waitForAgentToolDefinitions(agent, tools, { attempts = 200, delayMs = 25 } = {}) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return agentToolDefinitions(agent, tools); } catch (error) {
      if (error?.code !== 'TOOL_REGISTRY_UNAVAILABLE') throw error;
      last = error;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw last;
}

export async function waitForAgentToolNames(agent, tools, options) {
  return (await waitForAgentToolDefinitions(agent, tools, options)).map(tool => tool.name);
}
