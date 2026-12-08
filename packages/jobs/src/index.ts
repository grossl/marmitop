// @mt/jobs: the job framework, the queue handlers, their Postgres stores, and the
// Anthropic adapter (ADR-045). apps/worker runs the poll loop; apps/api will run kicks and drains.

export { AnthropicAssistantModel } from "./ai/anthropic-model";
export { type AiConfig, readAiConfig } from "./ai/config";
export {
  DEFAULT_DRAIN_DEADLINE_MS,
  type JobsConfig,
  MIN_INTERNAL_SECRET_LENGTH,
  readJobsConfig,
} from "./config";
export * from "./framework";
export { buildRegistry } from "./registry";
export {
  createJobRuntime,
  type JobRuntime,
  type JobRuntimeOptions,
  KICK_DELAY_MARGIN_MS,
  MAX_KICK_DELAY_SECONDS,
} from "./runtime";
