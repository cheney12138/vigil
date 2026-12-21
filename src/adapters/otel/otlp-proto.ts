// ============================================================================
// Zero-dependency OTLP Protobuf Wire Decoder (Logs, Traces, Metrics)
// ============================================================================

export interface OtlpAnyValue {
  readonly stringValue?: string;
  readonly boolValue?: boolean;
  readonly intValue?: string | number;
  readonly doubleValue?: number;
  readonly arrayValue?: { readonly values?: readonly OtlpAnyValue[] };
  readonly kvlistValue?: { readonly values?: readonly OtlpKeyValue[] };
  readonly bytesValue?: string | Uint8Array;
}

export interface OtlpKeyValue {
  readonly key?: string;
  readonly value?: OtlpAnyValue;
}

export interface OtlpResource {
  readonly attributes?: readonly OtlpKeyValue[];
}

export interface OtlpScope {
  readonly name?: string;
  readonly version?: string;
  readonly attributes?: readonly OtlpKeyValue[];
}

export interface OtlpLogRecord {
  readonly timeUnixNano?: string | number;
  readonly observedTimeUnixNano?: string | number;
  readonly severityNumber?: number;
  readonly severityText?: string;
  readonly body?: OtlpAnyValue;
  readonly attributes?: readonly OtlpKeyValue[];
  readonly traceId?: string;
  readonly spanId?: string;
  readonly eventName?: string;
}

export interface OtlpScopeLogs {
  readonly scope?: OtlpScope;
  readonly logRecords?: readonly OtlpLogRecord[];
}

export interface OtlpResourceLogs {
  readonly resource?: OtlpResource;
  readonly scopeLogs?: readonly OtlpScopeLogs[];
}

export interface OtlpExportLogsRequest {
  readonly resourceLogs?: readonly OtlpResourceLogs[];
}

export interface OtlpSpanEvent {
  readonly timeUnixNano?: string | number;
  readonly name?: string;
  readonly attributes?: readonly OtlpKeyValue[];
}

export interface OtlpSpanStatus {
  readonly message?: string;
  readonly code?: number;
}

export interface OtlpSpan {
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly name?: string;
  readonly kind?: number;
  readonly startTimeUnixNano?: string | number;
  readonly endTimeUnixNano?: string | number;
  readonly attributes?: readonly OtlpKeyValue[];
  readonly events?: readonly OtlpSpanEvent[];
  readonly status?: OtlpSpanStatus;
}

export interface OtlpScopeSpans {
  readonly scope?: OtlpScope;
  readonly spans?: readonly OtlpSpan[];
}

export interface OtlpResourceSpans {
  readonly resource?: OtlpResource;
  readonly scopeSpans?: readonly OtlpScopeSpans[];
}

export interface OtlpExportTracesRequest {
  readonly resourceSpans?: readonly OtlpResourceSpans[];
}

export interface OtlpScopeMetrics {
  readonly scope?: OtlpScope;
  readonly metricCount?: number;
}

export interface OtlpResourceMetrics {
  readonly resource?: OtlpResource;
  readonly scopeMetrics?: readonly OtlpScopeMetrics[];
}

export interface OtlpExportMetricsRequest {
  readonly resourceMetrics?: readonly OtlpResourceMetrics[];
}

const MAX_PROTO_DEPTH = 16;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

export class OtlpProtobufDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OtlpProtobufDecodeError';
  }
}

class ProtoReader {
  private readonly view: DataView;
  offset: number;
  readonly end: number;

  constructor(
    private readonly buf: Uint8Array,
    start = 0,
    end = buf.length,
  ) {
    if (start < 0 || end < start || end > buf.length) {
      throw new OtlpProtobufDecodeError('Protobuf slice bounds out of range');
    }
    this.offset = start;
    this.end = end;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  hasMore(): boolean {
    return this.offset < this.end;
  }

  readVarint64(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i += 1) {
      if (this.offset >= this.end) {
        throw new OtlpProtobufDecodeError('Truncated protobuf varint');
      }
      const byte = this.buf[this.offset]!;
      this.offset += 1;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
    }
    throw new OtlpProtobufDecodeError('Malformed protobuf varint (>10 bytes)');
  }

  readTag(): { readonly fieldNumber: number; readonly wireType: number } {
    const raw = this.readVarint64();
    if (raw > 0xffffffffn || raw === 0n) {
      throw new OtlpProtobufDecodeError(`Invalid protobuf tag: ${raw.toString()}`);
    }
    const tag = Number(raw);
    return {
      fieldNumber: tag >>> 3,
      wireType: tag & 0x07,
    };
  }

  readLengthBounds(): { readonly start: number; readonly end: number } {
    const rawLen = this.readVarint64();
    if (rawLen < 0n || rawLen > BigInt(this.end - this.offset)) {
      throw new OtlpProtobufDecodeError('Protobuf length-delimited field exceeds bounds');
    }
    const len = Number(rawLen);
    const start = this.offset;
    const end = start + len;
    this.offset = end;
    return { start, end };
  }

  readString(): string {
    const { start, end } = this.readLengthBounds();
    return UTF8_DECODER.decode(this.buf.subarray(start, end));
  }

  readBytes(): Uint8Array {
    const { start, end } = this.readLengthBounds();
    return this.buf.slice(start, end);
  }

  readHexBytes(): string | undefined {
    const { start, end } = this.readLengthBounds();
    if (start === end) {
      return undefined;
    }
    let hex = '';
    for (let i = start; i < end; i += 1) {
      hex += this.buf[i]!.toString(16).padStart(2, '0');
    }
    return hex;
  }

  readFixed64BigUint(): bigint {
    if (this.offset + 8 > this.end) {
      throw new OtlpProtobufDecodeError('Truncated protobuf fixed64');
    }
    const value = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return value;
  }

  readDouble(): number {
    if (this.offset + 8 > this.end) {
      throw new OtlpProtobufDecodeError('Truncated protobuf double');
    }
    const value = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return value;
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0: {
        this.readVarint64();
        return;
      }
      case 1: {
        if (this.offset + 8 > this.end) {
          throw new OtlpProtobufDecodeError('Truncated protobuf fixed64 skip');
        }
        this.offset += 8;
        return;
      }
      case 2: {
        this.readLengthBounds();
        return;
      }
      case 5: {
        if (this.offset + 4 > this.end) {
          throw new OtlpProtobufDecodeError('Truncated protobuf fixed32 skip');
        }
        this.offset += 4;
        return;
      }
      default: {
        throw new OtlpProtobufDecodeError(`Unsupported protobuf wire type: ${wireType}`);
      }
    }
  }

  subReader(bounds: { readonly start: number; readonly end: number }): ProtoReader {
    return new ProtoReader(this.buf, bounds.start, bounds.end);
  }
}

function assertDepth(depth: number): void {
  if (depth > MAX_PROTO_DEPTH) {
    throw new OtlpProtobufDecodeError(`Protobuf nesting depth exceeded ${MAX_PROTO_DEPTH}`);
  }
}

function decodeSignedInt64(raw: bigint): string | number {
  const signed = BigInt.asIntN(64, raw);
  if (
    signed >= BigInt(Number.MIN_SAFE_INTEGER) &&
    signed <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(signed);
  }
  return signed.toString();
}

function decodeAnyValue(reader: ProtoReader, depth: number): OtlpAnyValue {
  assertDepth(depth);
  let result: OtlpAnyValue = {};

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for AnyValue.string_value');
        result = { stringValue: reader.readString() };
        break;
      }
      case 2: {
        if (wireType !== 0) throw new OtlpProtobufDecodeError('Invalid wireType for AnyValue.bool_value');
        result = { boolValue: reader.readVarint64() !== 0n };
        break;
      }
      case 3: {
        if (wireType !== 0) throw new OtlpProtobufDecodeError('Invalid wireType for AnyValue.int_value');
        result = { intValue: decodeSignedInt64(reader.readVarint64()) };
        break;
      }
      case 4: {
        if (wireType !== 1) throw new OtlpProtobufDecodeError('Invalid wireType for AnyValue.double_value');
        result = { doubleValue: reader.readDouble() };
        break;
      }
      case 5: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for AnyValue.array_value');
        const bounds = reader.readLengthBounds();
        result = { arrayValue: decodeArrayValue(reader.subReader(bounds), depth + 1) };
        break;
      }
      case 6: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for AnyValue.kvlist_value');
        const bounds = reader.readLengthBounds();
        result = { kvlistValue: decodeKeyValueList(reader.subReader(bounds), depth + 1) };
        break;
      }
      case 7: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for AnyValue.bytes_value');
        result = { bytesValue: reader.readBytes() };
        break;
      }
      default: {
        reader.skipField(wireType);
        break;
      }
    }
  }

  return result;
}

function decodeArrayValue(
  reader: ProtoReader,
  depth: number,
): { readonly values: readonly OtlpAnyValue[] } {
  assertDepth(depth);
  const values: OtlpAnyValue[] = [];
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ArrayValue.values');
      const bounds = reader.readLengthBounds();
      values.push(decodeAnyValue(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }
  return { values };
}

function decodeKeyValueList(
  reader: ProtoReader,
  depth: number,
): { readonly values: readonly OtlpKeyValue[] } {
  assertDepth(depth);
  const values: OtlpKeyValue[] = [];
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for KeyValueList.values');
      const bounds = reader.readLengthBounds();
      values.push(decodeKeyValue(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }
  return { values };
}

function decodeKeyValue(reader: ProtoReader, depth: number): OtlpKeyValue {
  assertDepth(depth);
  let key: string | undefined;
  let value: OtlpAnyValue | undefined;

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for KeyValue.key');
      key = reader.readString();
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for KeyValue.value');
      const bounds = reader.readLengthBounds();
      value = decodeAnyValue(reader.subReader(bounds), depth + 1);
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(key !== undefined ? { key } : {}),
    ...(value !== undefined ? { value } : {}),
  };
}

function decodeResource(reader: ProtoReader, depth: number): OtlpResource {
  assertDepth(depth);
  const attributes: OtlpKeyValue[] = [];
  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Resource.attributes');
      const bounds = reader.readLengthBounds();
      attributes.push(decodeKeyValue(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }
  return { attributes };
}

function decodeScope(reader: ProtoReader, depth: number): OtlpScope {
  assertDepth(depth);
  let name: string | undefined;
  let version: string | undefined;
  const attributes: OtlpKeyValue[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Scope.name');
      name = reader.readString();
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Scope.version');
      version = reader.readString();
    } else if (fieldNumber === 3) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Scope.attributes');
      const bounds = reader.readLengthBounds();
      attributes.push(decodeKeyValue(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(attributes.length > 0 ? { attributes } : {}),
  };
}

function decodeLogRecord(reader: ProtoReader, depth: number): OtlpLogRecord {
  assertDepth(depth);
  let timeUnixNano: string | undefined;
  let observedTimeUnixNano: string | undefined;
  let severityNumber: number | undefined;
  let severityText: string | undefined;
  let body: OtlpAnyValue | undefined;
  const attributes: OtlpKeyValue[] = [];
  let traceId: string | undefined;
  let spanId: string | undefined;
  let eventName: string | undefined;

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1: {
        if (wireType !== 1) throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.time_unix_nano');
        timeUnixNano = reader.readFixed64BigUint().toString();
        break;
      }
      case 2: {
        if (wireType !== 0) throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.severity_number');
        severityNumber = Number(BigInt.asIntN(32, reader.readVarint64()));
        break;
      }
      case 3: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.severity_text');
        severityText = reader.readString();
        break;
      }
      case 5: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.body');
        const bounds = reader.readLengthBounds();
        body = decodeAnyValue(reader.subReader(bounds), depth + 1);
        break;
      }
      case 6: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.attributes');
        const bounds = reader.readLengthBounds();
        attributes.push(decodeKeyValue(reader.subReader(bounds), depth + 1));
        break;
      }
      case 9: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.trace_id');
        traceId = reader.readHexBytes();
        break;
      }
      case 10: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.span_id');
        spanId = reader.readHexBytes();
        break;
      }
      case 11: {
        if (wireType !== 1) {
          throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.observed_time_unix_nano');
        }
        observedTimeUnixNano = reader.readFixed64BigUint().toString();
        break;
      }
      case 12: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for LogRecord.event_name');
        eventName = reader.readString();
        break;
      }
      default: {
        reader.skipField(wireType);
        break;
      }
    }
  }

  return {
    ...(timeUnixNano !== undefined ? { timeUnixNano } : {}),
    ...(observedTimeUnixNano !== undefined ? { observedTimeUnixNano } : {}),
    ...(severityNumber !== undefined ? { severityNumber } : {}),
    ...(severityText !== undefined ? { severityText } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(attributes.length > 0 ? { attributes } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(spanId !== undefined ? { spanId } : {}),
    ...(eventName !== undefined ? { eventName } : {}),
  };
}

function decodeScopeLogs(reader: ProtoReader, depth: number): OtlpScopeLogs {
  assertDepth(depth);
  let scope: OtlpScope | undefined;
  const logRecords: OtlpLogRecord[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ScopeLogs.scope');
      const bounds = reader.readLengthBounds();
      scope = decodeScope(reader.subReader(bounds), depth + 1);
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ScopeLogs.log_records');
      const bounds = reader.readLengthBounds();
      logRecords.push(decodeLogRecord(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(scope !== undefined ? { scope } : {}),
    logRecords,
  };
}

function decodeResourceLogs(reader: ProtoReader, depth: number): OtlpResourceLogs {
  assertDepth(depth);
  let resource: OtlpResource | undefined;
  const scopeLogs: OtlpScopeLogs[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ResourceLogs.resource');
      const bounds = reader.readLengthBounds();
      resource = decodeResource(reader.subReader(bounds), depth + 1);
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ResourceLogs.scope_logs');
      const bounds = reader.readLengthBounds();
      scopeLogs.push(decodeScopeLogs(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(resource !== undefined ? { resource } : {}),
    scopeLogs,
  };
}

export function decodeOtlpLogsProtobuf(buf: Uint8Array): OtlpExportLogsRequest {
  const reader = new ProtoReader(buf);
  const resourceLogs: OtlpResourceLogs[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) {
        throw new OtlpProtobufDecodeError('Invalid wireType for ExportLogsServiceRequest.resource_logs');
      }
      const bounds = reader.readLengthBounds();
      resourceLogs.push(decodeResourceLogs(reader.subReader(bounds), 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return { resourceLogs };
}

function decodeSpanEvent(reader: ProtoReader, depth: number): OtlpSpanEvent {
  assertDepth(depth);
  let timeUnixNano: string | undefined;
  let name: string | undefined;
  const attributes: OtlpKeyValue[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 1) throw new OtlpProtobufDecodeError('Invalid wireType for Span.Event.time_unix_nano');
      timeUnixNano = reader.readFixed64BigUint().toString();
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.Event.name');
      name = reader.readString();
    } else if (fieldNumber === 3) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.Event.attributes');
      const bounds = reader.readLengthBounds();
      attributes.push(decodeKeyValue(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(timeUnixNano !== undefined ? { timeUnixNano } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(attributes.length > 0 ? { attributes } : {}),
  };
}

function decodeSpanStatus(reader: ProtoReader, depth: number): OtlpSpanStatus {
  assertDepth(depth);
  let message: string | undefined;
  let code: number | undefined;

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Status.message');
      message = reader.readString();
    } else if (fieldNumber === 3) {
      if (wireType !== 0) throw new OtlpProtobufDecodeError('Invalid wireType for Status.code');
      code = Number(BigInt.asIntN(32, reader.readVarint64()));
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(message !== undefined ? { message } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

function decodeSpan(reader: ProtoReader, depth: number): OtlpSpan {
  assertDepth(depth);
  let traceId: string | undefined;
  let spanId: string | undefined;
  let parentSpanId: string | undefined;
  let name: string | undefined;
  let kind: number | undefined;
  let startTimeUnixNano: string | undefined;
  let endTimeUnixNano: string | undefined;
  const attributes: OtlpKeyValue[] = [];
  const events: OtlpSpanEvent[] = [];
  let status: OtlpSpanStatus | undefined;

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.trace_id');
        traceId = reader.readHexBytes();
        break;
      }
      case 2: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.span_id');
        spanId = reader.readHexBytes();
        break;
      }
      case 4: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.parent_span_id');
        parentSpanId = reader.readHexBytes();
        break;
      }
      case 5: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.name');
        name = reader.readString();
        break;
      }
      case 6: {
        if (wireType !== 0) throw new OtlpProtobufDecodeError('Invalid wireType for Span.kind');
        kind = Number(BigInt.asIntN(32, reader.readVarint64()));
        break;
      }
      case 7: {
        if (wireType !== 1) throw new OtlpProtobufDecodeError('Invalid wireType for Span.start_time_unix_nano');
        startTimeUnixNano = reader.readFixed64BigUint().toString();
        break;
      }
      case 8: {
        if (wireType !== 1) throw new OtlpProtobufDecodeError('Invalid wireType for Span.end_time_unix_nano');
        endTimeUnixNano = reader.readFixed64BigUint().toString();
        break;
      }
      case 9: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.attributes');
        const bounds = reader.readLengthBounds();
        attributes.push(decodeKeyValue(reader.subReader(bounds), depth + 1));
        break;
      }
      case 11: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.events');
        const bounds = reader.readLengthBounds();
        events.push(decodeSpanEvent(reader.subReader(bounds), depth + 1));
        break;
      }
      case 15: {
        if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for Span.status');
        const bounds = reader.readLengthBounds();
        status = decodeSpanStatus(reader.subReader(bounds), depth + 1);
        break;
      }
      default: {
        reader.skipField(wireType);
        break;
      }
    }
  }

  return {
    ...(traceId !== undefined ? { traceId } : {}),
    ...(spanId !== undefined ? { spanId } : {}),
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(startTimeUnixNano !== undefined ? { startTimeUnixNano } : {}),
    ...(endTimeUnixNano !== undefined ? { endTimeUnixNano } : {}),
    ...(attributes.length > 0 ? { attributes } : {}),
    ...(events.length > 0 ? { events } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

function decodeScopeSpans(reader: ProtoReader, depth: number): OtlpScopeSpans {
  assertDepth(depth);
  let scope: OtlpScope | undefined;
  const spans: OtlpSpan[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ScopeSpans.scope');
      const bounds = reader.readLengthBounds();
      scope = decodeScope(reader.subReader(bounds), depth + 1);
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ScopeSpans.spans');
      const bounds = reader.readLengthBounds();
      spans.push(decodeSpan(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(scope !== undefined ? { scope } : {}),
    spans,
  };
}

function decodeResourceSpans(reader: ProtoReader, depth: number): OtlpResourceSpans {
  assertDepth(depth);
  let resource: OtlpResource | undefined;
  const scopeSpans: OtlpScopeSpans[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ResourceSpans.resource');
      const bounds = reader.readLengthBounds();
      resource = decodeResource(reader.subReader(bounds), depth + 1);
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ResourceSpans.scope_spans');
      const bounds = reader.readLengthBounds();
      scopeSpans.push(decodeScopeSpans(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(resource !== undefined ? { resource } : {}),
    scopeSpans,
  };
}

export function decodeOtlpTracesProtobuf(buf: Uint8Array): OtlpExportTracesRequest {
  const reader = new ProtoReader(buf);
  const resourceSpans: OtlpResourceSpans[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) {
        throw new OtlpProtobufDecodeError('Invalid wireType for ExportTraceServiceRequest.resource_spans');
      }
      const bounds = reader.readLengthBounds();
      resourceSpans.push(decodeResourceSpans(reader.subReader(bounds), 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return { resourceSpans };
}

function decodeScopeMetrics(reader: ProtoReader, depth: number): OtlpScopeMetrics {
  assertDepth(depth);
  let scope: OtlpScope | undefined;
  let metricCount = 0;

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ScopeMetrics.scope');
      const bounds = reader.readLengthBounds();
      scope = decodeScope(reader.subReader(bounds), depth + 1);
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ScopeMetrics.metrics');
      reader.readLengthBounds();
      metricCount += 1;
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(scope !== undefined ? { scope } : {}),
    metricCount,
  };
}

function decodeResourceMetrics(reader: ProtoReader, depth: number): OtlpResourceMetrics {
  assertDepth(depth);
  let resource: OtlpResource | undefined;
  const scopeMetrics: OtlpScopeMetrics[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ResourceMetrics.resource');
      const bounds = reader.readLengthBounds();
      resource = decodeResource(reader.subReader(bounds), depth + 1);
    } else if (fieldNumber === 2) {
      if (wireType !== 2) throw new OtlpProtobufDecodeError('Invalid wireType for ResourceMetrics.scope_metrics');
      const bounds = reader.readLengthBounds();
      scopeMetrics.push(decodeScopeMetrics(reader.subReader(bounds), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(resource !== undefined ? { resource } : {}),
    scopeMetrics,
  };
}

export function decodeOtlpMetricsProtobuf(buf: Uint8Array): OtlpExportMetricsRequest {
  const reader = new ProtoReader(buf);
  const resourceMetrics: OtlpResourceMetrics[] = [];

  while (reader.hasMore()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1) {
      if (wireType !== 2) {
        throw new OtlpProtobufDecodeError('Invalid wireType for ExportMetricsServiceRequest.resource_metrics');
      }
      const bounds = reader.readLengthBounds();
      resourceMetrics.push(decodeResourceMetrics(reader.subReader(bounds), 1));
    } else {
      reader.skipField(wireType);
    }
  }

  return { resourceMetrics };
}
