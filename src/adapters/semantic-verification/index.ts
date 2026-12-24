// ============================================================================
// SemanticVerificationAnalyzer — 0-LLM M10.1 + M10.2 Read-Only Coordinator
//
// Combines:
// - M10.1: AST-level test tampering & assertion-weakening audit (TS Compiler API + Swift/Python/Java/Go)
// - M10.2: Breaking exported contract diff extraction + consumer symbol reference extraction
//
// Zero LLM calls, zero network, zero disk writes; all parsers run in-memory and fail closed to [].
// ============================================================================

import { analyzeNonTsTestSemanticTampering } from '../../domain/semantic-test-audit.js';
import { isTestFilePath } from '../../domain/silent-risk-scanner.js';
import type {
  ExportedContractChange,
  SilentRiskFinding,
  SymbolReferenceRecord,
} from '../../domain/types.js';
import {
  extractExportedContractChanges,
  extractSymbolReferences,
} from './contract-extractor.js';
import { analyzeTsTestAstTampering } from './ts-test-ast-analyzer.js';

const TS_JS_EXTS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
]);

const CODE_EXTS: ReadonlySet<string> = new Set([
  ...TS_JS_EXTS,
  '.swift',
  '.py',
  '.java',
  '.kt',
  '.kts',
  '.go',
]);

function extensionOf(filePath: string): string {
  const clean = filePath.trim().replace(/\\/gu, '/');
  const slashIdx = clean.lastIndexOf('/');
  const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const dotIdx = base.lastIndexOf('.');
  return dotIdx > 0 ? base.slice(dotIdx).toLowerCase() : '';
}

export interface FileSemanticAnalysisInput {
  readonly filePath: string;
  readonly beforeContent: string;
  readonly afterContent: string;
  readonly unifiedDiff?: string;
}

export interface FileSemanticAnalysisResult {
  readonly semanticFindings: readonly SilentRiskFinding[];
  readonly contractChanges: readonly ExportedContractChange[];
  readonly symbolReferences: readonly SymbolReferenceRecord[];
  readonly semanticTestAudited?: boolean;
}

export function isSemanticAuditableCodePath(filePath: string): boolean {
  return CODE_EXTS.has(extensionOf(filePath));
}

export function analyzeFileSemantics(
  input: FileSemanticAnalysisInput,
): FileSemanticAnalysisResult {
  const ext = extensionOf(input.filePath);
  if (!CODE_EXTS.has(ext)) {
    return {
      semanticFindings: [],
      contractChanges: [],
      symbolReferences: [],
    };
  }

  const isTest = isTestFilePath(input.filePath);
  let semanticFindings: readonly SilentRiskFinding[] = [];
  let contractChanges: readonly ExportedContractChange[] = [];
  let symbolReferences: readonly SymbolReferenceRecord[] = [];
  let semanticTestAudited = false;

  try {
    if (isTest) {
      if (TS_JS_EXTS.has(ext)) {
        semanticFindings = analyzeTsTestAstTampering({
          filePath: input.filePath,
          beforeContent: input.beforeContent,
          afterContent: input.afterContent,
        });
      } else {
        semanticFindings = analyzeNonTsTestSemanticTampering({
          filePath: input.filePath,
          beforeContent: input.beforeContent,
          afterContent: input.afterContent,
          ...(input.unifiedDiff === undefined ? {} : { unifiedDiff: input.unifiedDiff }),
        });
      }
      semanticTestAudited = true;
    } else if (input.beforeContent.length > 0 && input.beforeContent !== input.afterContent) {
      contractChanges = extractExportedContractChanges({
        filePath: input.filePath,
        beforeContent: input.beforeContent,
        afterContent: input.afterContent,
      });
    }

    if (input.afterContent.length > 0) {
      symbolReferences = extractSymbolReferences({
        filePath: input.filePath,
        content: input.afterContent,
      });
    }
  } catch {
    // Fail-closed: semantic enrichment must never crash diff fetching.
  }

  return {
    semanticFindings,
    contractChanges,
    symbolReferences,
    ...(semanticTestAudited ? { semanticTestAudited: true } : {}),
  };
}
