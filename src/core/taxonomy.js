import { ALL_ROLES } from './roles.js';

/** Shared dashboard vocabulary. Keep dependencies browser-safe and inliner-compatible. */

export const CALL_TERMINAL_STATUSES = Object.freeze(['succeeded', 'failed', 'cancelled', 'indeterminate']);
export const CALL_TERMINAL = new Set(CALL_TERMINAL_STATUSES);

export const DELIVERY_PENDING_STATES = Object.freeze(['queued', 'sent', 'unconfirmed']);
export const DELIVERY_PENDING = new Set(DELIVERY_PENDING_STATES);

export const FILE_EDITING_TOOLS = Object.freeze(['read', 'glob', 'grep', 'write', 'edit']);
export const DEFAULT_NATIVE_TOOL_NAMES = Object.freeze([...FILE_EDITING_TOOLS, 'bash']);
// Image tools are opt-in; generation also requires a host provider.
export const NATIVE_TOOL_NAMES = Object.freeze([...DEFAULT_NATIVE_TOOL_NAMES, 'read_image', 'image_generate']);
export const NATIVE_TOOLS = new Set(NATIVE_TOOL_NAMES);

export const ROLE_NAMES = ALL_ROLES;
export const ROLES = new Set(ROLE_NAMES);
