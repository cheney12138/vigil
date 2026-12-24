import { isNoiseFilePath } from './code-change-analyzer.js';
import type { FileChangeCategory, TechStack } from './types.js';

// ============================================================================
// Pure 0-Token Unified File Classification Kernel
//
// Zero Node I/O, zero clocks, zero LLM calls, 100% deterministic.
// Decouples orthogonal responsibilities previously overloaded onto a single
// boolean (`isExemptDocOrConfigPath`):
//   1. Default compile/test delivery gate (`countsForDefaultDeliveryGate`)
//   2. Multi-worker concurrent write conflict (`participatesInConflict`)
//   3. Visible diff & Git reconciliation (`isVisibleChange`, `isGitDiscoverable`)
//   4. High-impact / security config & secret scanning (`isHighImpactConfig`,
//      `isSecurityOrGuardConfig`, `participatesInSecretScan`)
//   5. 0-Token structured syntax validation (`needsSyntaxCheck`)
// ============================================================================

export type FileRole =
  | 'noise'
  | 'doc_or_meta'
  | 'lockfile'
  | 'data_or_asset'
  | 'runtime_or_gate_config'
  | 'contract_or_ddl'
  | 'build_manifest'
  | 'source_code';

export type VerificationRequirement = 'none' | 'contract_only' | 'build_or_test';

export interface FileClassification {
  readonly role: FileRole;
  /** Wire-level simplified category sent to macOS/CLI clients. */
  readonly fileCategory: FileChangeCategory;
  /** Language stack for real source code files (preserves `detectFileTechStack` semantics). */
  readonly techStack: TechStack | undefined;
  /** Associated ecosystem stack for build manifests (e.g. package.json -> ts, pom.xml -> java). */
  readonly inferredConfigStack: TechStack | undefined;
  readonly verificationRequirement: VerificationRequirement;
  /** True for build manifests, security/gate configs, and key runtime/infra configs (Rule 4). */
  readonly isHighImpactConfig: boolean;
  /** True specifically for security/environment/CI/guard boundary configs that always warrant review. */
  readonly isSecurityOrGuardConfig: boolean;
  readonly isTestFile: boolean;
  /** Whether the file is eligible for 0-Token JSON/YAML/XML syntax sanity validation. */
  readonly needsSyntaxCheck: boolean;
  // Orthogonal downstream switches
  readonly isVisibleChange: boolean;
  readonly isGitDiscoverable: boolean;
  readonly participatesInConflict: boolean;
  readonly countsForDefaultDeliveryGate: boolean;
  readonly participatesInSecretScan: boolean;
}

const FILE_TECH_STACK_BY_EXT: Readonly<Record<string, TechStack>> = {
  '.ts': 'ts',
  '.tsx': 'ts',
  '.js': 'ts',
  '.jsx': 'ts',
  '.mjs': 'ts',
  '.cjs': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.vue': 'ts',
  '.svelte': 'ts',
  '.swift': 'swift',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.kt': 'java',
  '.kts': 'java',
};

const OTHER_SOURCE_CODE_EXTS: ReadonlySet<string> = new Set([
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.scala',
  '.dart',
  '.ex',
  '.exs',
  '.sh',
  '.bash',
  '.zsh',
]);

const DOC_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.mdx',
  '.txt',
  '.rst',
  '.adoc',
  '.log',
  '.drawio',
]);

const DOC_OR_META_BASENAMES: ReadonlySet<string> = new Set([
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.prettierrc',
  '.npmrc',
  '.nvmrc',
  '.node-version',
  '.python-version',
  '.ruby-version',
  '.tool-versions',
  'license',
  'license.md',
  'changelog.md',
  'readme',
  'readme.md',
  'agents.md',
  'claude.md',
  'design.md',
  'product.md',
  'todo.md',
]);

const LOCKFILE_BASENAMES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'package.resolved',
  'cargo.lock',
  'poetry.lock',
  'uv.lock',
  'pipfile.lock',
  'go.sum',
  'go.work.sum',
  'podfile.lock',
  'gemfile.lock',
  'composer.lock',
  'flake.lock',
  'gradle.lockfile',
  '.terraform.lock.hcl',
  'packages.lock.json',
]);

const GENERATED_DIR_RE = /(?:^|\/)(?:dist|target|out|\.next|\.nuxt)\//iu;
const GENERATED_FILE_RE = /(?:\.pb\.go|_pb2\.py|\.generated\.[^/]+|\.g\.dart|\.freezed\.dart)$/iu;

const TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__)\//iu;
const TEST_SUFFIX_RE = /\.(?:test|spec)\.[^./]+$/iu;
const SWIFT_TEST_FILE_RE = /Tests?\.swift$/u;
const SNAPSHOT_PATH_RE = /(?:^|\/)__snapshots__\/|\.snap$/iu;

const DOCS_DIR_RE = /(?:^|\/)docs\//iu;
const FIXTURE_OR_MOCK_DIR_RE =
  /(?:^|\/)(?:fixtures?|__fixtures__|mocks?|__mocks__|testdata|examples?|samples?|src\/test\/resources)\//iu;
const LOCALE_OR_ASSET_DIR_RE = /(?:^|\/)(?:locales?|i18n)\//iu;
const XCODE_ASSETS_JSON_RE = /\.xcassets\/.*\/contents\.json$/iu;
const SOURCE_OR_CONFIG_DIR_RE =
  /(?:^|\/)(?:src|app|apps|config|conf|resources|server|backend|packages|macos)\//iu;
const VSCODE_DIR_RE = /(?:^|\/)\.vscode\//iu;

const STRUCTURED_DATA_OR_CONFIG_EXTS: ReadonlySet<string> = new Set([
  '.json',
  '.jsonc',
  '.json5',
  '.jsonl',
  '.ndjson',
  '.yaml',
  '.yml',
  '.xml',
  '.toml',
  '.ini',
  '.properties',
  '.plist',
  '.csv',
  '.tsv',
]);

const SYNTAX_CHECK_EXTS: ReadonlySet<string> = new Set([
  '.json',
  '.jsonl',
  '.ndjson',
  '.yaml',
  '.yml',
  '.xml',
  '.plist',
]);

const STANDALONE_STYLE_OR_MARKUP_EXTS: ReadonlySet<string> = new Set([
  '.css',
  '.scss',
  '.less',
  '.html',
  '.htm',
  '.svg',
  '.strings',
  '.xcstrings',
]);

// Build manifests: basename -> inferred TechStack (or null when stack-neutral)
const BUILD_MANIFEST_BASENAME_STACK: Readonly<Record<string, TechStack | null>> = {
  'package.json': 'ts',
  'jsconfig.json': 'ts',
  'biome.json': 'ts',
  'biome.jsonc': 'ts',
  'turbo.json': 'ts',
  'nx.json': 'ts',
  'deno.json': 'ts',
  'deno.jsonc': 'ts',
  'angular.json': 'ts',
  'pnpm-workspace.yaml': 'ts',
  '.eslintrc.json': 'ts',
  'package.swift': 'swift',
  'project.yml': 'swift',
  'info.plist': 'swift',
  'pom.xml': 'java',
  'settings.xml': 'java',
  'build.gradle': 'java',
  'build.gradle.kts': 'java',
  'settings.gradle': 'java',
  'settings.gradle.kts': 'java',
  'androidmanifest.xml': 'java',
  'cargo.toml': 'rust',
  'rust-toolchain.toml': 'rust',
  'go.mod': 'go',
  'go.work': 'go',
  'pyproject.toml': 'python',
  'setup.py': 'python',
  'setup.cfg': 'python',
  'composer.json': null,
  makefile: null,
  'cmakelists.txt': null,
};

const TSCONFIG_RE = /^(?:ts|js)config(?:\.[^/]+)?\.json$/iu;
const BUILD_CONFIG_SCRIPT_RE =
  /^(?:vite|vitest|webpack|rollup|babel|jest|eslint)\.config\.[^/]+$/iu;
const PRETTIERRC_RE = /^\.prettierrc(?:\.[^/]+)?$/iu;
const BUILD_APP_SCRIPT_RE = /build-app\.sh$/iu;
const CSPROJ_RE = /\.csproj$/iu;
const XCODE_PROJECT_CONFIG_RE = /\.(?:pbxproj|xcconfig)$/iu;

const CONTRACT_OR_DDL_EXTS: ReadonlySet<string> = new Set([
  '.proto',
  '.thrift',
  '.graphql',
  '.gql',
  '.sql',
  '.avsc',
]);
const OPENAPI_OR_SCHEMA_RE =
  /^(?:(?:openapi|swagger)\.(?:json|ya?ml)|.+\.schema\.json)$/iu;
const MYBATIS_MAPPER_RE = /mapper\.xml$/iu;

// Security / guard / CI / container boundary configs (high-impact review, not default unit-test gate)
const ENV_REAL_RE = /^\.env(?:\.[^/]+)?$/iu;
const ENV_EXAMPLE_RE = /\.(?:example|sample|template)$/iu;
const AGENTPULSE_CONFIG_RE = /(?:^|\/)\.agentpulse\/(?:rules|guard-config)\.json$/iu;
const GITHUB_WORKFLOW_RE = /(?:^|\/)\.github\/workflows\/.+\.ya?ml$/iu;
const DOCKERFILE_RE = /^dockerfile(?:\..+)?$/iu;
const DOCKER_COMPOSE_RE = /^docker-compose(?:\.[^/]+)?\.ya?ml$/iu;
const ENTITLEMENTS_RE = /\.entitlements$/iu;
const MCP_OR_AGENT_SETTINGS_RE =
  /(?:^|\/)(?:\.mcp\.json|\.claude\/settings(?:\.[^/]+)?\.json|\.gemini\/config\/hooks\.json|\.codex\/hooks\.json)$/iu;

// Key runtime application / infra configs
const SPRING_APP_CONFIG_RE =
  /^(?:application|bootstrap)(?:-[^/]+)?\.(?:ya?ml|properties)$/iu;
const RUNTIME_HIGH_IMPACT_BASENAMES: ReadonlySet<string> = new Set([
  'tauri.conf.json',
  'routes.json',
  'manifest.json',
  'chart.yaml',
  'vercel.json',
  'wrangler.json',
  'wrangler.toml',
]);
const APPSETTINGS_RE = /^appsettings(?:\.[^/]+)?\.json$/iu;
const LOGBACK_RE = /^logback(?:-[^/]+)?\.xml$/iu;
const K8S_OR_HELM_DIR_RE = /(?:^|\/)(?:k8s|kubernetes|helm|charts)\//iu;
const WORKFLOW_DATA_JSON_RE =
  /^(?:flow_save_[^/]+|.+_(?:input|output|payload|state|report|result)|state|report)\.json$/iu;
const WORKDIR_ROOT_DATA_RE =
  /(?:^|\/)(?:workdir|workspace)\/[^/]+\.(?:json|jsonl|ndjson|csv|tsv)$/iu;

function normalizePath(filePath: string): string {
  return filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/');
}

function basenameOf(normPath: string): string {
  const trimmed = normPath.replace(/\/+$/u, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function extensionOf(baseLower: string): string {
  const idx = baseLower.lastIndexOf('.');
  if (idx <= 0 || idx === baseLower.length - 1) {
    return '';
  }
  return baseLower.slice(idx);
}

function isTestFilePath(normPath: string, base: string): boolean {
  return (
    SNAPSHOT_PATH_RE.test(normPath) ||
    TEST_DIR_RE.test(normPath) ||
    TEST_SUFFIX_RE.test(base) ||
    SWIFT_TEST_FILE_RE.test(base)
  );
}

function makeResult(
  partial: Omit<
    FileClassification,
    'isVisibleChange' | 'isGitDiscoverable' | 'participatesInConflict' | 'countsForDefaultDeliveryGate'
  > & {
    readonly isVisibleChange?: boolean;
    readonly isGitDiscoverable?: boolean;
    readonly participatesInConflict?: boolean;
    readonly countsForDefaultDeliveryGate?: boolean;
  },
): FileClassification {
  const role = partial.role;
  const isVisibleChange = partial.isVisibleChange ?? role !== 'noise';
  const isGitDiscoverable =
    partial.isGitDiscoverable ??
    (role !== 'noise' && role !== 'doc_or_meta' && role !== 'lockfile');
  const participatesInConflict =
    partial.participatesInConflict ??
    (role !== 'noise' && role !== 'doc_or_meta' && role !== 'lockfile');
  const countsForDefaultDeliveryGate =
    partial.countsForDefaultDeliveryGate ??
    partial.verificationRequirement === 'build_or_test';
  return {
    ...partial,
    isVisibleChange,
    isGitDiscoverable,
    participatesInConflict,
    countsForDefaultDeliveryGate,
  };
}

/**
 * Classifies a workspace file path into an orthogonal, deterministic file role
 * and capability set (0 Node I/O, 0 LLM).
 */
export function classifyFilePath(filePath: string): FileClassification {
  const norm = normalizePath(filePath);
  const base = basenameOf(norm);
  const baseLower = base.toLowerCase();
  const ext = extensionOf(baseLower);
  const techStack = ext.length > 0 ? FILE_TECH_STACK_BY_EXT[ext] : undefined;
  const isTestFile = isTestFilePath(norm, base);
  const isCodeExt = techStack !== undefined || OTHER_SOURCE_CODE_EXTS.has(ext);
  const needsSyntaxCheck = SYNTAX_CHECK_EXTS.has(ext);

  // Tier 0: Noise / ephemeral paths
  if (baseLower.length === 0 || isNoiseFilePath(norm)) {
    return makeResult({
      role: 'noise',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck: false,
      participatesInSecretScan: false,
    });
  }

  // Tier 2a: Test snapshots MUST never be exempted (manual edits can fake green tests)
  if (SNAPSHOT_PATH_RE.test(norm)) {
    return makeResult({
      role: 'source_code',
      fileCategory: 'source',
      techStack,
      inferredConfigStack: undefined,
      verificationRequirement: 'build_or_test',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: true,
      needsSyntaxCheck: false,
      participatesInSecretScan: false,
    });
  }

  // Tier 2b: Ecosystem lockfiles & generated output artifacts
  if (
    LOCKFILE_BASENAMES.has(baseLower) ||
    ext === '.lock' ||
    GENERATED_DIR_RE.test(norm) ||
    GENERATED_FILE_RE.test(norm)
  ) {
    return makeResult({
      role: 'lockfile',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck: false,
      participatesInSecretScan: false,
    });
  }

  // Tier 2c: docs/** (non-executable documentation assets) & IDE metadata (.vscode/*)
  if ((DOCS_DIR_RE.test(norm) && !isCodeExt) || VSCODE_DIR_RE.test(norm)) {
    return makeResult({
      role: 'doc_or_meta',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck: false,
      participatesInSecretScan: false,
    });
  }

  // Tier 2d: Fixtures / mocks / testdata / examples — non-code files inside are NEVER build manifests
  if (FIXTURE_OR_MOCK_DIR_RE.test(norm) && !isCodeExt) {
    return makeResult({
      role: 'data_or_asset',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: true,
      needsSyntaxCheck,
      participatesInSecretScan: false,
    });
  }

  // Tier 2e: i18n / locales / Xcode asset catalog JSON
  if (
    (LOCALE_OR_ASSET_DIR_RE.test(norm) && !isCodeExt) ||
    XCODE_ASSETS_JSON_RE.test(norm)
  ) {
    return makeResult({
      role: 'data_or_asset',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck,
      participatesInSecretScan: true,
    });
  }

  // Tier 3a: Security / guard / CI / container boundary configs
  if (
    (ENV_REAL_RE.test(baseLower) && !ENV_EXAMPLE_RE.test(baseLower)) ||
    AGENTPULSE_CONFIG_RE.test(norm) ||
    GITHUB_WORKFLOW_RE.test(norm) ||
    DOCKERFILE_RE.test(baseLower) ||
    DOCKER_COMPOSE_RE.test(baseLower) ||
    ENTITLEMENTS_RE.test(baseLower) ||
    MCP_OR_AGENT_SETTINGS_RE.test(norm)
  ) {
    return makeResult({
      role: 'runtime_or_gate_config',
      fileCategory: 'config_high_impact',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'contract_only',
      isHighImpactConfig: true,
      isSecurityOrGuardConfig: true,
      isTestFile: false,
      needsSyntaxCheck,
      participatesInSecretScan: true,
    });
  }

  // Example .env files (.env.example, .env.sample, .env.template)
  if (ENV_REAL_RE.test(baseLower) && ENV_EXAMPLE_RE.test(baseLower)) {
    return makeResult({
      role: 'data_or_asset',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck: false,
      participatesInSecretScan: false,
    });
  }

  // Tier 3b: Build manifests & compiler/toolchain configs (require build/test verification)
  if (
    Object.prototype.hasOwnProperty.call(BUILD_MANIFEST_BASENAME_STACK, baseLower) ||
    TSCONFIG_RE.test(baseLower) ||
    BUILD_CONFIG_SCRIPT_RE.test(baseLower) ||
    BUILD_APP_SCRIPT_RE.test(norm) ||
    CSPROJ_RE.test(baseLower) ||
    XCODE_PROJECT_CONFIG_RE.test(baseLower)
  ) {
    let inferredConfigStack: TechStack | undefined;
    if (Object.prototype.hasOwnProperty.call(BUILD_MANIFEST_BASENAME_STACK, baseLower)) {
      inferredConfigStack = BUILD_MANIFEST_BASENAME_STACK[baseLower] ?? undefined;
    } else if (TSCONFIG_RE.test(baseLower) || BUILD_CONFIG_SCRIPT_RE.test(baseLower)) {
      inferredConfigStack = 'ts';
    } else if (XCODE_PROJECT_CONFIG_RE.test(baseLower)) {
      inferredConfigStack = 'swift';
    }
    return makeResult({
      role: 'build_manifest',
      fileCategory: 'config_high_impact',
      techStack,
      inferredConfigStack,
      verificationRequirement: 'build_or_test',
      isHighImpactConfig: true,
      isSecurityOrGuardConfig: false,
      isTestFile,
      needsSyntaxCheck,
      participatesInSecretScan: true,
    });
  }

  // Tier 3c: Contracts / IDL / Schema / SQL / MyBatis mappers
  if (
    CONTRACT_OR_DDL_EXTS.has(ext) ||
    OPENAPI_OR_SCHEMA_RE.test(baseLower) ||
    MYBATIS_MAPPER_RE.test(baseLower)
  ) {
    const isCodeContract = CONTRACT_OR_DDL_EXTS.has(ext);
    return makeResult({
      role: 'contract_or_ddl',
      fileCategory: isCodeContract ? 'source' : 'config_high_impact',
      techStack: undefined,
      inferredConfigStack: MYBATIS_MAPPER_RE.test(baseLower) ? 'java' : undefined,
      verificationRequirement: 'build_or_test',
      isHighImpactConfig: MYBATIS_MAPPER_RE.test(baseLower) || OPENAPI_OR_SCHEMA_RE.test(baseLower),
      isSecurityOrGuardConfig: false,
      isTestFile,
      needsSyntaxCheck,
      participatesInSecretScan: true,
    });
  }

  // Tier 3d: Pure documentation & repo formatting metadata
  if (
    DOC_OR_META_BASENAMES.has(baseLower) ||
    PRETTIERRC_RE.test(baseLower) ||
    DOC_EXTENSIONS.has(ext)
  ) {
    return makeResult({
      role: 'doc_or_meta',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck: false,
      participatesInSecretScan: baseLower === '.npmrc',
    });
  }

  // Tier 3e: Real source code (6 core stacks + C/C++/C#/Ruby/PHP/Shell)
  if (isCodeExt) {
    return makeResult({
      role: 'source_code',
      fileCategory: 'source',
      techStack,
      inferredConfigStack: undefined,
      verificationRequirement: 'build_or_test',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile,
      needsSyntaxCheck: false,
      participatesInSecretScan: !isTestFile,
    });
  }

  // Tier 3f: Named runtime application & K8s/Helm configs (syntax + security scan, no forced unit-test gate)
  if (
    SPRING_APP_CONFIG_RE.test(baseLower) ||
    RUNTIME_HIGH_IMPACT_BASENAMES.has(baseLower) ||
    APPSETTINGS_RE.test(baseLower) ||
    LOGBACK_RE.test(baseLower) ||
    (K8S_OR_HELM_DIR_RE.test(norm) && (ext === '.yaml' || ext === '.yml' || ext === '.json'))
  ) {
    return makeResult({
      role: 'runtime_or_gate_config',
      fileCategory: 'config_high_impact',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'contract_only',
      isHighImpactConfig: true,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck,
      participatesInSecretScan: true,
    });
  }

  // Tier 3g: Explicit workflow data payloads & single-level workdir data files
  if (WORKFLOW_DATA_JSON_RE.test(baseLower) || WORKDIR_ROOT_DATA_RE.test(norm)) {
    return makeResult({
      role: 'data_or_asset',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck,
      participatesInSecretScan: true,
    });
  }

  // Tier 3h: Structured data / unknown configs (split by source/config dir vs outside)
  if (STRUCTURED_DATA_OR_CONFIG_EXTS.has(ext)) {
    const insideSourceOrConfigDir = SOURCE_OR_CONFIG_DIR_RE.test(norm);
    return makeResult({
      role: insideSourceOrConfigDir ? 'runtime_or_gate_config' : 'data_or_asset',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: insideSourceOrConfigDir ? 'contract_only' : 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile,
      needsSyntaxCheck,
      participatesInSecretScan: !isTestFile,
    });
  }

  // Tier 3i: Standalone styles / static HTML / SVG / localization strings
  if (STANDALONE_STYLE_OR_MARKUP_EXTS.has(ext)) {
    return makeResult({
      role: 'data_or_asset',
      fileCategory: 'data_or_doc',
      techStack: undefined,
      inferredConfigStack: undefined,
      verificationRequirement: 'none',
      isHighImpactConfig: false,
      isSecurityOrGuardConfig: false,
      isTestFile: false,
      needsSyntaxCheck: ext === '.svg',
      participatesInSecretScan: true,
    });
  }

  // Fallback for unknown non-exempt extensions (e.g. custom source/DSL files):
  // keep conservative default gate behavior unless exempted by deliveryContracts.
  return makeResult({
    role: 'source_code',
    fileCategory: 'source',
    techStack: undefined,
    inferredConfigStack: undefined,
    verificationRequirement: 'build_or_test',
    isHighImpactConfig: false,
    isSecurityOrGuardConfig: false,
    isTestFile,
    needsSyntaxCheck: false,
    participatesInSecretScan: !isTestFile,
  });
}

/** Maps any file path to the simplified wire-level `FileChangeCategory`. */
export function toFileChangeCategory(filePath: string): FileChangeCategory {
  return classifyFilePath(filePath).fileCategory;
}

/** True when a file path warrants 0-Token structured syntax validation (JSON/YAML/XML/Plist/SVG). */
export function isStructuredSyntaxCheckPath(filePath: string): boolean {
  return classifyFilePath(filePath).needsSyntaxCheck;
}
