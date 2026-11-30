/**
 * obot contract v1. Source of truth for every surface:
 *  - ControlApi (REST + SSE)            api.ts
 *  - AgentTools (MCP per run)           tools.ts
 *  - RunnerPort + remote wire protocol  runner.ts
 *  - ServerEvent (stream + webhooks)    events.ts
 * Requirements: docs/REQUIREMENTS.md. Traceability is enforced by contract/check.ts.
 */
export type * from "./primitives";
export type * from "./config";
export type * from "./intake";
export type * from "./work";
export type * from "./context";
export type * from "./authority";
export type * from "./auth";
export type * from "./people";
export type * from "./ops";
export type * from "./events";
export type * from "./api";
export type * from "./tools";
export type * from "./runner";
export type { ApiError, ErrorCode } from "./errors";
export { LIMITS } from "./errors";
export { EGRESS_CLASSES } from "./authority";
