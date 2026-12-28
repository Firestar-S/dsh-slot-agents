// One immutable capability policy per plugin instance. Discovery never adds grants.
export const HOST_TOOL_EFFECTS = Object.freeze(['read', 'read-media', 'write', 'generate', 'network', 'execute', 'external-write']);
const builtin = {
  read: ['read'], glob: ['read'], grep: ['read'], read_image: ['read-media'],
  write: ['write'], edit: ['write'], bash: ['execute'], image_generate: ['generate', 'write', 'network'],
};
const reserved = new Set(`subagent subagent_fork send_message interrupt_agent list_agents list_subagent_models wait_agent workflow ask_user_question plugin_manager cordis_inspect create_goal get_goal update_goal schedule_create schedule_edit schedule_list schedule_view skill todo_write job_kill job_list job_output present
bind_peer draft_asset preview_asset derive_module list_modules inspect_module check_module suggest_wiring instantiate_module retry_instantiation call_module inspect_instance inspect_call pause_call resume_call cancel_call accept_output dispose_instance query_clerk resolve_request promote_queued_call reactivate_group ask_secretary list_active_tasks select_task preview_capabilities inspect_recovery recover_root call_children peer_observe peer_message next_composition_step inspect_assignment submit_plan revise_work accept_work publish_preview submit_report submit_request inspect_artifact submit_review fulfill_provision submit_result clerk_search clerk_task_search clerk_history_read clerk_task_read clerk_read submit_clerk_report`.split(/\s+/));

export function isConfigurableHostToolName(name) {
  return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name) &&
    !name.includes('__') && !(name in builtin) && !reserved.has(name);
}

export function createToolRegistry(hostTools = []) {
  if (!Array.isArray(hostTools)) throw new TypeError('hostTools must be an array');
  const grants = new Map();
  function add(name, effects, description, source) {
    const readOnly = effects.every(effect => effect === 'read' || effect === 'read-media');
    grants.set(name, Object.freeze({ name, effects: Object.freeze([...effects]), description, source, readOnly }));
  }
  for (const [name, effects] of Object.entries(builtin)) add(name, effects, name, 'builtin');
  for (const item of hostTools) {
    if (!item || !isConfigurableHostToolName(item.name)) throw new TypeError(`Invalid or reserved host tool name: ${item?.name}`);
    const { name, effects, description = name } = item;
    if (grants.has(name)) throw new TypeError(`Duplicate host tool ${name}`);
    if (Object.keys(item).some(key => !['name', 'effects', 'description'].includes(key)) || typeof description !== 'string' || !description.trim()) throw new TypeError(`Invalid host tool declaration: ${name}`);
    if (!Array.isArray(effects) || !effects.length || new Set(effects).size !== effects.length || ![...effects].every(effect => HOST_TOOL_EFFECTS.includes(effect))) throw new TypeError(`Invalid host tool effects: ${name}`);
    add(name, effects, description, 'host');
  }
  return Object.freeze({ names: Object.freeze([...grants.keys()]), has: name => grants.has(name),
    get: name => grants.get(name), list: () => [...grants.values()], isReadOnly: name => grants.get(name)?.readOnly === true });
}
export const defaultToolRegistry = createToolRegistry();
