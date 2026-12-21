export { DEFAULT_OTLP_PORT } from '../../ports/live.js';
export {
  clampOtelPort,
  defaultOtelConfigPath,
  loadOtelConfigSync,
  saveOtelConfigSync,
  type OtelConfig,
} from './config-store.js';
export {
  OtelFactMapper,
  type OtelFactMapperOptions,
  type OtelMappedBatch,
} from './fact-mapper.js';
export {
  displayNameForOtelAgent,
  normalizeOtlpLogsPayload,
  normalizeOtlpTracesPayload,
  resolveOtelAgentId,
} from './normalizer.js';
export {
  OtlpProtobufDecodeError,
  decodeOtlpLogsProtobuf,
  decodeOtlpMetricsProtobuf,
  decodeOtlpTracesProtobuf,
  type OtlpAnyValue,
  type OtlpExportLogsRequest,
  type OtlpExportMetricsRequest,
  type OtlpExportTracesRequest,
  type OtlpKeyValue,
  type OtlpLogRecord,
  type OtlpResource,
  type OtlpResourceLogs,
  type OtlpResourceMetrics,
  type OtlpResourceSpans,
  type OtlpScope,
  type OtlpScopeLogs,
  type OtlpScopeMetrics,
  type OtlpScopeSpans,
  type OtlpSpan,
  type OtlpSpanEvent,
  type OtlpSpanStatus,
} from './otlp-proto.js';
export { OtelLiveReceiver, type OtelLiveReceiverOptions } from './receiver.js';
export {
  OtlpToolIntegrationManager,
  type OtlpToolIntegrationManagerOptions,
} from './tool-integrations.js';
