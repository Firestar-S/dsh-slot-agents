// Native module API. Workflow/employee/roster compatibility exports are removed.
export { ROLE, LEDGER_ROLES, CLERK_ROLES, ALL_ROLES } from './core/roles.js';
export { MODULE_FORMAT, SPEC_VERSION, DEFAULT_LIMITS, normalizeModuleSpec, parseModuleSpec, createSupervisedModuleSpec, createFileEditingModuleSpec } from './module/spec.js';
export { normalizeExactRef, normalizePort, normalizePorts, normalizeBinding, normalizeBindings, validatePortValue, matchPortTypes } from './module/ports.js';
export { compileModule } from './module/compiler.js';
export { createCompositionPlan, resolveReadyInputs, resolveCompositionOutputs } from './module/wiring.js';
export { createExecutionPlan, projectPositionInputs } from './module/execution-plan.js';
export { createInteraction, validateInteraction, projectInteraction, normalizeInteractionPayload, INTERACTION_VERSION, INTERACTION_KINDS } from './module/interaction.js';
export { MODULE_ROLE_PROMPTS, MODULE_ROLE_TOOLS, MODULE_TOOL_CONTRACTS } from './module/role-contracts.js';
export { normalizeSkillSpec, normalizeDocumentSpec, normalizeToolSpec, moduleCard } from './module/assets.js';
export { createToolRegistry, defaultToolRegistry, HOST_TOOL_EFFECTS } from './core/tool-registry.js';
export { suggestWiring } from './module/suggest.js';
export { ModuleAuthoring } from './module/authoring.js';
export { MODULE_RUNTIME_VERSION } from './runtime/module-runtime.js';
export { CAPABILITY_API_VERSION, CapabilityPolicies, CapabilityPolicyError, normalizeAuthorization } from './runtime/capability-policies.js';
export { ModuleMonitor } from './runtime/module-monitor.js';
export { inspectRecovery, recoveryPlan } from './runtime/module-recovery.js';
export { registerHandle, resolveHandle, revokeHandle, inspectPeer } from './runtime/module-peers.js';
export { ModuleComposition } from './runtime/module-composition.js';
export { LIBRARY_ROOT_NAME, LIBRARY_CATEGORIES, CATALOG_KINDS, libraryRoot, libraryCategoryDir, catalogKindDir, taskRecordRoot, taskRecordDir } from './store/library-paths.js';
// Writers and runtime dispatch remain behind authorized host facades.
