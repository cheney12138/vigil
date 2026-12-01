// ============================================================================
// Antigravity (AGY) 只读实时适配器门面
// ============================================================================

export {
  AntigravityTranscriptParser,
  ANTIGRAVITY_AGENT_TYPE,
  cleanAgyUserContent,
  decodeAgyArgValue,
  decodeAgyArgs,
  parseAntigravityTranscript,
  type AntigravityFeedResult,
  type AntigravityParserOptions,
} from './parser.js';

export {
  defaultAntigravityDbPath,
  defaultAntigravityRoot,
  fileUriToPath,
  isAntigravityRunning,
  parseAntigravityTimestamp,
  parseWorkspaceCwd,
  readAntigravityConversations,
  type AntigravityConversationMeta,
  type AntigravityDbReaderOptions,
} from './db-reader.js';

export {
  AntigravityLiveTailer,
  type AntigravityLiveTailerOptions,
} from './live-tailer.js';
