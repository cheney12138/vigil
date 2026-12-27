import { createRequire } from 'node:module';
import type * as TypeScript from 'typescript';
import type {
  ExportedContractChange,
  SymbolReferenceRecord,
} from '../../domain/types.js';

let cachedTs: typeof TypeScript | undefined;
function getTs(): typeof TypeScript {
  if (cachedTs === undefined) {
    cachedTs = createRequire(import.meta.url)('typescript') as typeof TypeScript;
  }
  return cachedTs;
}

// ============================================================================
// 0-LLM Exported Contract Change & Symbol Reference Extractor (M10.2)
//
// Pure in-memory static analysis over before/after file text.
// Supports TypeScript/JavaScript (via TypeScript Compiler API), Swift, and Python.
// Never throws: returns [] on unsupported extensions or malformed input.
// ============================================================================

const MAX_REFERENCES_PER_FILE = 200;

const TS_JS_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
]);

const SWIFT_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'else',
  'for',
  'while',
  'repeat',
  'switch',
  'guard',
  'return',
  'throw',
  'throws',
  'rethrows',
  'try',
  'catch',
  'func',
  'init',
  'deinit',
  'class',
  'struct',
  'enum',
  'protocol',
  'extension',
  'actor',
  'import',
  'let',
  'var',
  'self',
  'super',
  'true',
  'false',
  'nil',
  'as',
  'is',
  'in',
  'where',
  'case',
  'default',
  'break',
  'continue',
  'defer',
  'do',
  'await',
  'async',
  'some',
  'any',
  'Type',
  'Self',
]);

const PYTHON_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'elif',
  'else',
  'for',
  'while',
  'return',
  'yield',
  'raise',
  'try',
  'except',
  'finally',
  'with',
  'as',
  'def',
  'class',
  'import',
  'from',
  'pass',
  'break',
  'continue',
  'lambda',
  'await',
  'async',
  'True',
  'False',
  'None',
  'and',
  'or',
  'not',
  'in',
  'is',
  'assert',
  'del',
  'global',
  'nonlocal',
  'print',
  'len',
  'range',
  'str',
  'int',
  'float',
  'bool',
  'list',
  'dict',
  'set',
  'tuple',
  'isinstance',
  'super',
]);

interface FunctionSignatureSummary {
  readonly minParams: number;
  readonly maxParams: number;
  readonly paramLabels: readonly string[];
  readonly line: number;
}

interface MemberSummary {
  readonly required: boolean;
  readonly line: number;
}

type ExportedDeclaration =
  | {
      readonly kind: 'function';
      readonly name: string;
      readonly signatures: readonly FunctionSignatureSummary[];
      readonly line: number;
    }
  | {
      readonly kind: 'container';
      readonly containerKind: 'type' | 'class' | 'enum';
      readonly name: string;
      readonly members: ReadonlyMap<string, MemberSummary>;
      readonly constructorSignatures: readonly FunctionSignatureSummary[];
      readonly line: number;
    }
  | {
      readonly kind: 'symbol';
      readonly name: string;
      readonly line: number;
    };

function getLowerExtension(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/gu, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = base.lastIndexOf('.');
  return dotIdx >= 0 ? base.slice(dotIdx).toLowerCase() : '';
}

function getTsScriptKind(ext: string, ts: typeof TypeScript): TypeScript.ScriptKind {
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function getOneBasedLine(sourceFile: TypeScript.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function hasModifierKind(node: TypeScript.Node, kind: TypeScript.SyntaxKind): boolean {
  const ts = getTs();
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = ts.getModifiers(node);
  return modifiers !== undefined && modifiers.some((m) => m.kind === kind);
}

function getPropertyNameText(nameNode: TypeScript.PropertyName): string | undefined {
  const ts = getTs();
  if (
    ts.isIdentifier(nameNode) ||
    ts.isStringLiteral(nameNode) ||
    ts.isNumericLiteral(nameNode) ||
    ts.isNoSubstitutionTemplateLiteral(nameNode)
  ) {
    return nameNode.text;
  }
  return undefined;
}

function formatTsParameterLabel(
  param: TypeScript.ParameterDeclaration,
  index: number,
  sourceFile: TypeScript.SourceFile,
): string {
  const ts = getTs();
  let baseName: string;
  if (ts.isIdentifier(param.name)) {
    baseName = param.name.text;
  } else {
    const raw = param.name.getText(sourceFile).replace(/\s+/gu, ' ').trim();
    baseName = raw.length > 0 && raw.length <= 20 ? raw : `arg${index + 1}`;
  }
  if (param.dotDotDotToken !== undefined) {
    return `...${baseName}`;
  }
  if (param.questionToken !== undefined || param.initializer !== undefined) {
    return `${baseName}?`;
  }
  return baseName;
}

function summarizeTsParameters(
  params: readonly TypeScript.ParameterDeclaration[],
  sourceFile: TypeScript.SourceFile,
  line: number,
): FunctionSignatureSummary {
  const ts = getTs();
  // TypeScript's explicit `this: Context` pseudo-parameter is erased at call sites.
  const effectiveParams = params.filter(
    (p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'),
  );
  let minParams = 0;
  let hasRest = false;
  const paramLabels: string[] = [];

  for (let i = 0; i < effectiveParams.length; i += 1) {
    const param = effectiveParams[i]!;
    if (param.dotDotDotToken !== undefined) {
      hasRest = true;
    }
    const isOptional =
      param.questionToken !== undefined ||
      param.initializer !== undefined ||
      param.dotDotDotToken !== undefined;
    if (!isOptional) {
      minParams += 1;
    }
    paramLabels.push(formatTsParameterLabel(param, i, sourceFile));
  }

  return {
    minParams,
    maxParams: hasRest ? Infinity : effectiveParams.length,
    paramLabels,
    line,
  };
}

function unwrapFunctionExpression(
  expr: TypeScript.Expression,
): TypeScript.ArrowFunction | TypeScript.FunctionExpression | undefined {
  const ts = getTs();
  let current: TypeScript.Expression = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
    return current;
  }
  return undefined;
}

function collectObjectTypeMembers(
  typeNode: TypeScript.TypeNode,
  sourceFile: TypeScript.SourceFile,
  members: Map<string, MemberSummary>,
): boolean {
  const ts = getTs();
  if (ts.isTypeLiteralNode(typeNode)) {
    for (const member of typeNode.members) {
      if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) {
        const memberName = getPropertyNameText(member.name);
        if (memberName !== undefined) {
          members.set(memberName, {
            required: member.questionToken === undefined,
            line: getOneBasedLine(sourceFile, member.getStart(sourceFile)),
          });
        }
      }
    }
    return true;
  }
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return collectObjectTypeMembers(typeNode.type, sourceFile, members);
  }
  if (ts.isIntersectionTypeNode(typeNode)) {
    let foundLiteral = false;
    for (const part of typeNode.types) {
      if (collectObjectTypeMembers(part, sourceFile, members)) {
        foundLiteral = true;
      }
    }
    return foundLiteral;
  }
  return false;
}

function collectClassDetails(
  node: TypeScript.ClassDeclaration,
  sourceFile: TypeScript.SourceFile,
): {
  readonly members: Map<string, MemberSummary>;
  readonly constructorSignatures: FunctionSignatureSummary[];
} {
  const ts = getTs();
  const members = new Map<string, MemberSummary>();
  const constructorOverloads: FunctionSignatureSummary[] = [];
  const constructorImpls: FunctionSignatureSummary[] = [];

  for (const member of node.members) {
    if (
      hasModifierKind(member, ts.SyntaxKind.PrivateKeyword) ||
      hasModifierKind(member, ts.SyntaxKind.ProtectedKeyword)
    ) {
      continue;
    }

    if (ts.isConstructorDeclaration(member)) {
      const summary = summarizeTsParameters(
        member.parameters,
        sourceFile,
        getOneBasedLine(sourceFile, member.getStart(sourceFile)),
      );
      if (member.body === undefined) {
        constructorOverloads.push(summary);
      } else {
        constructorImpls.push(summary);
      }
      continue;
    }

    if (
      ts.isPropertyDeclaration(member) ||
      ts.isMethodDeclaration(member) ||
      ts.isGetAccessorDeclaration(member) ||
      ts.isSetAccessorDeclaration(member)
    ) {
      if (ts.isPrivateIdentifier(member.name)) {
        continue;
      }
      const memberName = getPropertyNameText(member.name);
      if (memberName !== undefined) {
        const required = ts.isPropertyDeclaration(member)
          ? member.questionToken === undefined
          : true;
        if (!members.has(memberName)) {
          members.set(memberName, {
            required,
            line: getOneBasedLine(sourceFile, member.getStart(sourceFile)),
          });
        }
      }
    }
  }

  return {
    members,
    constructorSignatures:
      constructorOverloads.length > 0 ? constructorOverloads : constructorImpls,
  };
}

function registerTsDeclaration(
  stmt: TypeScript.Statement,
  sourceFile: TypeScript.SourceFile,
  localDecls: Map<string, ExportedDeclaration>,
  exported: Map<string, ExportedDeclaration>,
): void {
  const ts = getTs();
  const isExported = hasModifierKind(stmt, ts.SyntaxKind.ExportKeyword);
  const isDefault = hasModifierKind(stmt, ts.SyntaxKind.DefaultKeyword);

  if (ts.isFunctionDeclaration(stmt)) {
    const name = stmt.name?.text ?? (isDefault ? 'default' : undefined);
    if (name === undefined) {
      return;
    }
    const line = getOneBasedLine(sourceFile, stmt.getStart(sourceFile));
    const sig = summarizeTsParameters(stmt.parameters, sourceFile, line);
    const targetMap = isExported ? exported : localDecls;
    const existing = targetMap.get(name);
    // Keep overload signatures distinct from the implementation body when overloads exist.
    if (existing !== undefined && existing.kind === 'function') {
      targetMap.set(name, {
        kind: 'function',
        name,
        signatures: [...existing.signatures, sig],
        line: existing.line,
      });
    } else {
      targetMap.set(name, {
        kind: 'function',
        name,
        signatures: [sig],
        line,
      });
    }
    return;
  }

  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) {
        continue;
      }
      const name = decl.name.text;
      const line = getOneBasedLine(sourceFile, decl.getStart(sourceFile));
      const fnExpr =
        decl.initializer !== undefined
          ? unwrapFunctionExpression(decl.initializer)
          : undefined;
      const entry: ExportedDeclaration =
        fnExpr !== undefined
          ? {
              kind: 'function',
              name,
              signatures: [summarizeTsParameters(fnExpr.parameters, sourceFile, line)],
              line,
            }
          : { kind: 'symbol', name, line };
      if (isExported) {
        exported.set(name, entry);
      } else {
        localDecls.set(name, entry);
      }
    }
    return;
  }

  if (ts.isInterfaceDeclaration(stmt)) {
    const name = stmt.name.text;
    const line = getOneBasedLine(sourceFile, stmt.getStart(sourceFile));
    const members = new Map<string, MemberSummary>();
    for (const member of stmt.members) {
      if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) {
        const memberName = getPropertyNameText(member.name);
        if (memberName !== undefined) {
          members.set(memberName, {
            required: member.questionToken === undefined,
            line: getOneBasedLine(sourceFile, member.getStart(sourceFile)),
          });
        }
      }
    }
    const entry: ExportedDeclaration = {
      kind: 'container',
      containerKind: 'type',
      name,
      members,
      constructorSignatures: [],
      line,
    };
    if (isExported) {
      exported.set(name, entry);
    } else {
      localDecls.set(name, entry);
    }
    return;
  }

  if (ts.isTypeAliasDeclaration(stmt)) {
    const name = stmt.name.text;
    const line = getOneBasedLine(sourceFile, stmt.getStart(sourceFile));
    const members = new Map<string, MemberSummary>();
    const hasObjectMembers = collectObjectTypeMembers(stmt.type, sourceFile, members);
    const entry: ExportedDeclaration = hasObjectMembers
      ? {
          kind: 'container',
          containerKind: 'type',
          name,
          members,
          constructorSignatures: [],
          line,
        }
      : { kind: 'symbol', name, line };
    if (isExported) {
      exported.set(name, entry);
    } else {
      localDecls.set(name, entry);
    }
    return;
  }

  if (ts.isClassDeclaration(stmt)) {
    const name = stmt.name?.text ?? (isDefault ? 'default' : undefined);
    if (name === undefined) {
      return;
    }
    const line = getOneBasedLine(sourceFile, stmt.getStart(sourceFile));
    const details = collectClassDetails(stmt, sourceFile);
    const entry: ExportedDeclaration = {
      kind: 'container',
      containerKind: 'class',
      name,
      members: details.members,
      constructorSignatures: details.constructorSignatures,
      line,
    };
    if (isExported) {
      exported.set(name, entry);
    } else {
      localDecls.set(name, entry);
    }
    return;
  }

  if (ts.isEnumDeclaration(stmt)) {
    const name = stmt.name.text;
    const line = getOneBasedLine(sourceFile, stmt.getStart(sourceFile));
    const members = new Map<string, MemberSummary>();
    for (const member of stmt.members) {
      const memberName = getPropertyNameText(member.name);
      if (memberName !== undefined) {
        members.set(memberName, {
          required: true,
          line: getOneBasedLine(sourceFile, member.getStart(sourceFile)),
        });
      }
    }
    const entry: ExportedDeclaration = {
      kind: 'container',
      containerKind: 'enum',
      name,
      members,
      constructorSignatures: [],
      line,
    };
    if (isExported) {
      exported.set(name, entry);
    } else {
      localDecls.set(name, entry);
    }
  }
}

function extractTsExportMap(
  filePath: string,
  content: string,
  ext: string,
): Map<string, ExportedDeclaration> {
  const ts = getTs();
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    getTsScriptKind(ext, ts),
  );
  const localDecls = new Map<string, ExportedDeclaration>();
  const exported = new Map<string, ExportedDeclaration>();

  for (const stmt of sourceFile.statements) {
    registerTsDeclaration(stmt, sourceFile, localDecls, exported);
  }

  for (const stmt of sourceFile.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier === undefined &&
      stmt.exportClause !== undefined &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        const localName = (spec.propertyName ?? spec.name).text;
        const exportedName = spec.name.text;
        const resolved = localDecls.get(localName) ?? exported.get(localName);
        if (resolved !== undefined) {
          exported.set(exportedName, { ...resolved, name: exportedName });
        } else {
          exported.set(exportedName, {
            kind: 'symbol',
            name: exportedName,
            line: getOneBasedLine(sourceFile, spec.getStart(sourceFile)),
          });
        }
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      if (ts.isIdentifier(stmt.expression)) {
        const resolved = localDecls.get(stmt.expression.text);
        if (resolved !== undefined) {
          exported.set('default', { ...resolved, name: 'default' });
        }
      }
    }
  }

  return exported;
}

function aggregateFunctionSignatures(
  signatures: readonly FunctionSignatureSummary[],
): FunctionSignatureSummary | undefined {
  if (signatures.length === 0) {
    return undefined;
  }
  if (signatures.length === 1) {
    return signatures[0];
  }
  // If TS overloads exist (e.g. multiple FunctionDeclarations), callers can call
  // any overload, so minParams is the smallest and maxParams is the largest.
  let minParams = Infinity;
  let maxParams = 0;
  let representative = signatures[0]!;
  for (const sig of signatures) {
    if (sig.minParams < minParams) {
      minParams = sig.minParams;
      representative = sig;
    }
    if (sig.maxParams > maxParams) {
      maxParams = sig.maxParams;
    }
  }
  return {
    minParams,
    maxParams,
    paramLabels: representative.paramLabels,
    line: representative.line,
  };
}

function diffFunctionSignature(
  filePath: string,
  symbolName: string,
  beforeSig: FunctionSignatureSummary,
  afterSig: FunctionSignatureSummary,
  changes: ExportedContractChange[],
): void {
  const beforeParamsText = beforeSig.paramLabels.join(', ');
  const afterParamsText = afterSig.paramLabels.join(', ');
  const deltaText = `${symbolName}(${beforeParamsText}) → ${symbolName}(${afterParamsText})`;

  if (afterSig.minParams > beforeSig.minParams) {
    changes.push({
      filePath,
      symbolName,
      kind: 'required_param_added',
      signatureDelta: deltaText,
      line: afterSig.line,
      oldMinParams: beforeSig.minParams,
      newMinParams: afterSig.minParams,
      ...(Number.isFinite(beforeSig.maxParams)
        ? { oldMaxParams: beforeSig.maxParams }
        : {}),
      ...(Number.isFinite(afterSig.maxParams)
        ? { newMaxParams: afterSig.maxParams }
        : {}),
    });
  }

  if (
    Number.isFinite(afterSig.maxParams) &&
    afterSig.maxParams < beforeSig.maxParams
  ) {
    changes.push({
      filePath,
      symbolName,
      kind: 'param_count_changed',
      signatureDelta: deltaText,
      line: afterSig.line,
      oldMinParams: beforeSig.minParams,
      newMinParams: afterSig.minParams,
      ...(Number.isFinite(beforeSig.maxParams)
        ? { oldMaxParams: beforeSig.maxParams }
        : {}),
      newMaxParams: afterSig.maxParams,
    });
  }
}

function diffExportMaps(
  filePath: string,
  beforeMap: ReadonlyMap<string, ExportedDeclaration>,
  afterMap: ReadonlyMap<string, ExportedDeclaration>,
): ExportedContractChange[] {
  const changes: ExportedContractChange[] = [];

  for (const [name, beforeDecl] of beforeMap) {
    const afterDecl = afterMap.get(name);
    if (afterDecl === undefined) {
      changes.push({
        filePath,
        symbolName: name,
        kind: 'symbol_removed',
        signatureDelta: `已删除导出符号 ${name}`,
        line: beforeDecl.line,
      });
      continue;
    }

    if (beforeDecl.kind === 'function' && afterDecl.kind === 'function') {
      const beforeSig = aggregateFunctionSignatures(beforeDecl.signatures);
      const afterSig = aggregateFunctionSignatures(afterDecl.signatures);
      if (beforeSig !== undefined && afterSig !== undefined) {
        diffFunctionSignature(filePath, name, beforeSig, afterSig, changes);
      }
      continue;
    }

    if (beforeDecl.kind === 'container' && afterDecl.kind === 'container') {
      for (const [memberName, beforeMember] of beforeDecl.members) {
        const afterMember = afterDecl.members.get(memberName);
        if (afterMember === undefined) {
          changes.push({
            filePath,
            symbolName: name,
            kind: 'member_removed',
            signatureDelta: `${name}.${memberName} 已移除`,
            line: beforeMember.line,
            memberName,
          });
        } else if (!beforeMember.required && afterMember.required) {
          changes.push({
            filePath,
            symbolName: name,
            kind: 'member_made_required',
            signatureDelta: `${name}.${memberName} 改为必填`,
            line: afterMember.line,
            memberName,
          });
        }
      }

      const beforeCtor = aggregateFunctionSignatures(beforeDecl.constructorSignatures);
      const afterCtor = aggregateFunctionSignatures(afterDecl.constructorSignatures);
      if (beforeCtor !== undefined && afterCtor !== undefined) {
        diffFunctionSignature(filePath, name, beforeCtor, afterCtor, changes);
      }
    }
  }

  return changes;
}

// ============================================================================
// Comment & String Masking Helpers (Swift & Python)
// ============================================================================

function maskCStyleCommentsAndStrings(source: string): string {
  const chars: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let blockDepth = 0;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        chars.push('\n');
      } else {
        chars.push(' ');
      }
      continue;
    }

    if (blockDepth > 0) {
      if (ch === '/' && next === '*') {
        blockDepth += 1;
        chars.push(' ', ' ');
        i += 1;
      } else if (ch === '*' && next === '/') {
        blockDepth -= 1;
        chars.push(' ', ' ');
        i += 1;
      } else {
        chars.push(ch === '\n' ? '\n' : ' ');
      }
      continue;
    }

    if (inSingle) {
      if (ch === '\\' && next !== undefined) {
        chars.push(' ', next === '\n' ? '\n' : ' ');
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
      }
      chars.push(ch === '\n' ? '\n' : ' ');
      continue;
    }

    if (inDouble) {
      if (ch === '\\' && next !== undefined) {
        chars.push(' ', next === '\n' ? '\n' : ' ');
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      chars.push(ch === '\n' ? '\n' : ' ');
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      chars.push(' ', ' ');
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockDepth = 1;
      chars.push(' ', ' ');
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      chars.push(' ');
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      chars.push(' ');
      continue;
    }

    chars.push(ch);
  }

  return chars.join('');
}

function maskPythonCommentsAndStrings(source: string): string {
  const chars: string[] = [];
  let inComment = false;
  let quoteType: "'" | '"' | "'''" | '"""' | undefined;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    const third = source[i + 2];

    if (inComment) {
      if (ch === '\n') {
        inComment = false;
        chars.push('\n');
      } else {
        chars.push(' ');
      }
      continue;
    }

    if (quoteType !== undefined) {
      if (quoteType.length === 3) {
        if (ch === quoteType[0] && next === quoteType[0] && third === quoteType[0]) {
          chars.push(' ', ' ', ' ');
          i += 2;
          quoteType = undefined;
        } else {
          chars.push(ch === '\n' ? '\n' : ' ');
        }
        continue;
      }
      if (ch === '\\' && next !== undefined) {
        chars.push(' ', next === '\n' ? '\n' : ' ');
        i += 1;
        continue;
      }
      if (ch === quoteType) {
        quoteType = undefined;
      }
      chars.push(ch === '\n' ? '\n' : ' ');
      continue;
    }

    if (ch === '#') {
      inComment = true;
      chars.push(' ');
      continue;
    }

    if ((ch === "'" || ch === '"') && next === ch && third === ch) {
      quoteType = ch === "'" ? "'''" : '"""';
      chars.push(' ', ' ', ' ');
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quoteType = ch;
      chars.push(' ');
      continue;
    }

    chars.push(ch);
  }

  return chars.join('');
}

function createLineNumberLookup(text: string): (offset: number) => number {
  const starts: number[] = [0];
  let idx = text.indexOf('\n');
  while (idx !== -1) {
    starts.push(idx + 1);
    idx = text.indexOf('\n', idx + 1);
  }
  return (offset: number): number => {
    const clamped = Math.max(0, Math.min(offset, text.length));
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= clamped) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo + 1;
  };
}

function findMatchingDelimiter(
  text: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function splitTopLevelParams(paramBody: string): string[] {
  const trimmed = paramBody.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  let start = 0;

  for (let i = 0; i < paramBody.length; i += 1) {
    const ch = paramBody[i]!;
    const prev = paramBody[i - 1];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '<') angleDepth += 1;
    else if (ch === '>' && prev !== '-') angleDepth = Math.max(0, angleDepth - 1);
    else if (
      ch === ',' &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      angleDepth === 0
    ) {
      const part = paramBody.slice(start, i).trim();
      if (part.length > 0) {
        parts.push(part);
      }
      start = i + 1;
    }
  }

  const tail = paramBody.slice(start).trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

function hasTopLevelEquals(paramSegment: string): boolean {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;

  for (let i = 0; i < paramSegment.length; i += 1) {
    const ch = paramSegment[i]!;
    const next = paramSegment[i + 1];
    const prev = paramSegment[i - 1];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '<') angleDepth += 1;
    else if (ch === '>' && prev !== '-') angleDepth = Math.max(0, angleDepth - 1);
    else if (
      ch === '=' &&
      next !== '=' &&
      next !== '>' &&
      prev !== '=' &&
      prev !== '!' &&
      prev !== '<' &&
      prev !== '>' &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      angleDepth === 0
    ) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Swift Parser & Extractor
// ============================================================================

function parseSwiftParameterList(
  paramBody: string,
  line: number,
): FunctionSignatureSummary {
  const parts = splitTopLevelParams(paramBody);
  let minParams = 0;
  let hasVariadic = false;
  const paramLabels: string[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i]!;
    const hasDefault = hasTopLevelEquals(raw);
    const isVariadic = /\.\.\.\s*(?:=|$)/u.test(raw);
    if (isVariadic) {
      hasVariadic = true;
    }
    if (!hasDefault && !isVariadic) {
      minParams += 1;
    }
    const colonIdx = raw.indexOf(':');
    const header = (colonIdx >= 0 ? raw.slice(0, colonIdx) : raw).trim();
    const tokens = header.split(/\s+/u).filter((t) => t.length > 0);
    const label =
      tokens.length >= 2 && tokens[0] === '_'
        ? tokens[1]!
        : (tokens[0] ?? `arg${i + 1}`);
    paramLabels.push(hasDefault ? `${label}?` : label);
  }

  return {
    minParams,
    maxParams: hasVariadic ? Infinity : parts.length,
    paramLabels,
    line,
  };
}

function extractSwiftExportMap(content: string): Map<string, ExportedDeclaration> {
  const masked = maskCStyleCommentsAndStrings(content);
  const getLine = createLineNumberLookup(masked);
  const exported = new Map<string, ExportedDeclaration>();

  // Top-level public/open func declarations (brace depth 0)
  const funcRe =
    /(?:^|\n)[ \t]*(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?[ \t]+)*(?:public|open)[ \t]+(?:(?:final|static|class|override|mutating|nonmutating)[ \t]+)*func[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:<[^>{}()]+>)?[ \t]*\(/gu;

  for (const match of masked.matchAll(funcRe)) {
    const name = match[1];
    if (name === undefined) {
      continue;
    }
    const matchStart = match.index ?? 0;
    const openParenIdx = masked.indexOf('(', matchStart + match[0].length - 1);
    if (openParenIdx < 0) {
      continue;
    }
    const closeParenIdx = findMatchingDelimiter(masked, openParenIdx, '(', ')');
    if (closeParenIdx < 0) {
      continue;
    }
    const line = getLine(matchStart);
    const sig = parseSwiftParameterList(
      masked.slice(openParenIdx + 1, closeParenIdx),
      line,
    );
    exported.set(name, {
      kind: 'function',
      name,
      signatures: [sig],
      line,
    });
  }

  // Top-level public/open struct|class|enum|protocol|actor containers
  const containerRe =
    /(?:^|\n)[ \t]*(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?[ \t]+)*(?:public|open)[ \t]+(?:final[ \t]+)?(?:struct|class|enum|protocol|actor)[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b/gu;

  for (const match of masked.matchAll(containerRe)) {
    const name = match[1];
    if (name === undefined) {
      continue;
    }
    const matchStart = match.index ?? 0;
    const braceOpen = masked.indexOf('{', matchStart + match[0].length);
    if (braceOpen < 0) {
      continue;
    }
    const braceClose = findMatchingDelimiter(masked, braceOpen, '{', '}');
    if (braceClose < 0) {
      continue;
    }

    const bodyStart = braceOpen + 1;
    const body = masked.slice(bodyStart, braceClose);
    const members = new Map<string, MemberSummary>();

    const isProtocol = /\bprotocol\b/u.test(match[0]);
    const memberPropRe = isProtocol
      ? /(?:^|\n)[ \t]*(?:(?:static|class)[ \t]+)?(?:var|let)[ \t]+([A-Za-z_][A-Za-z0-9_]*)/gu
      : /(?:^|\n)[ \t]*(?:public|open)[ \t]+(?:(?:static|class|final|override|lazy|weak)[ \t]+)*(?:var|let)[ \t]+([A-Za-z_][A-Za-z0-9_]*)/gu;

    for (const pm of body.matchAll(memberPropRe)) {
      const mName = pm[1];
      if (mName !== undefined) {
        members.set(mName, {
          required: true,
          line: getLine(bodyStart + (pm.index ?? 0)),
        });
      }
    }

    const memberFuncRe = isProtocol
      ? /(?:^|\n)[ \t]*(?:(?:static|class|mutating)[ \t]+)?func[ \t]+([A-Za-z_][A-Za-z0-9_]*)/gu
      : /(?:^|\n)[ \t]*(?:public|open)[ \t]+(?:(?:static|class|final|override|mutating)[ \t]+)*func[ \t]+([A-Za-z_][A-Za-z0-9_]*)/gu;

    for (const fm of body.matchAll(memberFuncRe)) {
      const mName = fm[1];
      if (mName !== undefined) {
        members.set(mName, {
          required: true,
          line: getLine(bodyStart + (fm.index ?? 0)),
        });
      }
    }

    if (/\benum\b/u.test(match[0])) {
      const caseRe = /(?:^|\n)[ \t]*(?:indirect[ \t]+)?case[ \t]+([^\n{;]+)/gu;
      for (const cm of body.matchAll(caseRe)) {
        const rawCases = cm[1];
        if (rawCases === undefined) {
          continue;
        }
        const caseLine = getLine(bodyStart + (cm.index ?? 0));
        for (const item of splitTopLevelParams(rawCases)) {
          const idMatch = /^([A-Za-z_][A-Za-z0-9_]*)/u.exec(item.trim());
          if (idMatch?.[1] !== undefined) {
            members.set(idMatch[1], { required: true, line: caseLine });
          }
        }
      }
    }

    exported.set(name, {
      kind: 'container',
      containerKind: /\benum\b/u.test(match[0]) ? 'enum' : 'class',
      name,
      members,
      constructorSignatures: [],
      line: getLine(matchStart),
    });
  }

  return exported;
}

// ============================================================================
// Python Parser & Extractor
// ============================================================================

function parsePythonParameterList(
  paramBody: string,
  line: number,
  stripSelf: boolean,
): FunctionSignatureSummary {
  const rawParts = splitTopLevelParams(paramBody);
  let minParams = 0;
  let maxParams = 0;
  let hasVarArgs = false;
  const paramLabels: string[] = [];

  for (let i = 0; i < rawParts.length; i += 1) {
    const raw = rawParts[i]!.trim();
    if (raw === '/' || raw === '*') {
      continue;
    }
    if (raw.startsWith('**')) {
      hasVarArgs = true;
      paramLabels.push(raw.replace(/\s+/gu, ''));
      continue;
    }
    if (raw.startsWith('*')) {
      hasVarArgs = true;
      paramLabels.push(raw.split(':')[0]!.trim());
      continue;
    }
    const colonIdx = raw.indexOf(':');
    const eqIdx = raw.indexOf('=');
    const endOfName =
      colonIdx >= 0 && eqIdx >= 0
        ? Math.min(colonIdx, eqIdx)
        : colonIdx >= 0
          ? colonIdx
          : eqIdx >= 0
            ? eqIdx
            : raw.length;
    const paramName = raw.slice(0, endOfName).trim();
    if (stripSelf && paramLabels.length === 0 && (paramName === 'self' || paramName === 'cls')) {
      continue;
    }
    const hasDefault = hasTopLevelEquals(raw);
    if (!hasDefault) {
      minParams += 1;
    }
    maxParams += 1;
    paramLabels.push(hasDefault ? `${paramName}?` : paramName);
  }

  return {
    minParams,
    maxParams: hasVarArgs ? Infinity : maxParams,
    paramLabels,
    line,
  };
}

function extractPythonExportMap(content: string): Map<string, ExportedDeclaration> {
  const masked = maskPythonCommentsAndStrings(content);
  const getLine = createLineNumberLookup(masked);
  const exported = new Map<string, ExportedDeclaration>();

  // Top-level def (no leading indentation, non-underscore)
  const defRe = /(?:^|\n)(?:async[ \t]+)?def[ \t]+([A-Za-z][A-Za-z0-9_]*)[ \t]*\(/gu;
  for (const match of masked.matchAll(defRe)) {
    const name = match[1];
    if (name === undefined) {
      continue;
    }
    const matchStart = match.index ?? 0;
    const openParenIdx = masked.indexOf('(', matchStart + match[0].length - 1);
    if (openParenIdx < 0) {
      continue;
    }
    const closeParenIdx = findMatchingDelimiter(masked, openParenIdx, '(', ')');
    if (closeParenIdx < 0) {
      continue;
    }
    const line = getLine(matchStart);
    const sig = parsePythonParameterList(
      masked.slice(openParenIdx + 1, closeParenIdx),
      line,
      false,
    );
    exported.set(name, {
      kind: 'function',
      name,
      signatures: [sig],
      line,
    });
  }

  // Top-level class declarations and indented non-underscore methods
  const lines = masked.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]!;
    const classMatch = /^class[ \t]+([A-Za-z][A-Za-z0-9_]*)\b/u.exec(lineText);
    if (classMatch?.[1] === undefined) {
      continue;
    }
    const className = classMatch[1];
    const members = new Map<string, MemberSummary>();

    for (let j = idx + 1; j < lines.length; j += 1) {
      const subLine = lines[j]!;
      if (subLine.trim().length === 0) {
        continue;
      }
      if (!/^[ \t]+/u.test(subLine)) {
        break;
      }
      const methodMatch =
        /^[ \t]+(?:async[ \t]+)?def[ \t]+([A-Za-z][A-Za-z0-9_]*)[ \t]*\(/u.exec(subLine);
      if (methodMatch?.[1] !== undefined) {
        members.set(methodMatch[1], {
          required: true,
          line: j + 1,
        });
      }
    }

    exported.set(className, {
      kind: 'container',
      containerKind: 'class',
      name: className,
      members,
      constructorSignatures: [],
      line: idx + 1,
    });
  }

  return exported;
}

// ============================================================================
// Symbol Reference Extraction (TS/JS + Swift + Python)
// ============================================================================

interface ImportBinding {
  readonly exportedName: string;
  readonly importSpecifier: string;
}

class ReferenceCollector {
  private readonly records: SymbolReferenceRecord[] = [];
  private readonly seen = new Set<string>();

  constructor(private readonly filePath: string) {}

  add(record: Omit<SymbolReferenceRecord, 'filePath'>): void {
    if (this.records.length >= MAX_REFERENCES_PER_FILE) {
      return;
    }
    if (record.symbolName.trim().length === 0) {
      return;
    }
    const key = [
      record.symbolName,
      record.memberName ?? '',
      record.callArgCount ?? '',
      record.importSpecifier ?? '',
      record.line ?? '',
    ].join('\0');
    if (this.seen.has(key)) {
      return;
    }
    this.seen.add(key);
    this.records.push({
      filePath: this.filePath,
      ...record,
    });
  }

  build(): readonly SymbolReferenceRecord[] {
    return this.records;
  }
}

function getRightmostQualifiedName(name: TypeScript.EntityName): string {
  return getTs().isIdentifier(name) ? name.text : name.right.text;
}

function getLeftmostQualifiedName(name: TypeScript.EntityName): string {
  const ts = getTs();
  let curr: TypeScript.EntityName = name;
  while (ts.isQualifiedName(curr)) {
    curr = curr.left;
  }
  return curr.text;
}

function extractTsReferences(
  filePath: string,
  content: string,
  ext: string,
): readonly SymbolReferenceRecord[] {
  const ts = getTs();
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    getTsScriptKind(ext, ts),
  );

  const collector = new ReferenceCollector(filePath);
  const localBindings = new Map<string, ImportBinding>();
  const namespaceImports = new Map<string, string>();

  // Pass 1: collect import aliases & specifiers
  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) {
      continue;
    }
    const importSpecifier = stmt.moduleSpecifier.text;
    const line = getOneBasedLine(sourceFile, stmt.getStart(sourceFile));
    const clause = stmt.importClause;
    if (clause === undefined) {
      continue;
    }

    if (clause.name !== undefined) {
      const localName = clause.name.text;
      localBindings.set(localName, {
        exportedName: localName,
        importSpecifier,
      });
      collector.add({
        symbolName: localName,
        importSpecifier,
        line,
      });
    }

    if (clause.namedBindings !== undefined) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaceImports.set(clause.namedBindings.name.text, importSpecifier);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const elem of clause.namedBindings.elements) {
          const exportedName = (elem.propertyName ?? elem.name).text;
          const localName = elem.name.text;
          localBindings.set(localName, {
            exportedName,
            importSpecifier,
          });
          collector.add({
            symbolName: exportedName,
            importSpecifier,
            line: getOneBasedLine(sourceFile, elem.getStart(sourceFile)),
          });
        }
      }
    }
  }

  // Pass 2: walk AST for calls, constructors, property accesses, destructuring, object literals, and type references
  const visit = (node: TypeScript.Node): void => {
    if (ts.isCallExpression(node)) {
      const line = getOneBasedLine(sourceFile, node.getStart(sourceFile));
      const hasSpread = node.arguments.some((arg) => ts.isSpreadElement(arg));
      const callArgCount = hasSpread ? undefined : node.arguments.length;

      if (ts.isIdentifier(node.expression)) {
        const localName = node.expression.text;
        const binding = localBindings.get(localName);
        collector.add({
          symbolName: binding?.exportedName ?? localName,
          ...(callArgCount !== undefined ? { callArgCount } : {}),
          ...(binding !== undefined ? { importSpecifier: binding.importSpecifier } : {}),
          line,
        });
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        const methodName = node.expression.name.text;
        if (ts.isIdentifier(node.expression.expression)) {
          const objName = node.expression.expression.text;
          const nsSpec = namespaceImports.get(objName);
          if (nsSpec !== undefined) {
            collector.add({
              symbolName: methodName,
              ...(callArgCount !== undefined ? { callArgCount } : {}),
              importSpecifier: nsSpec,
              line,
            });
          } else {
            const objBinding = localBindings.get(objName);
            collector.add({
              symbolName: objBinding?.exportedName ?? objName,
              memberName: methodName,
              ...(callArgCount !== undefined ? { callArgCount } : {}),
              ...(objBinding !== undefined
                ? { importSpecifier: objBinding.importSpecifier }
                : {}),
              line,
            });
          }
        } else {
          collector.add({
            symbolName: methodName,
            memberName: methodName,
            ...(callArgCount !== undefined ? { callArgCount } : {}),
            line,
          });
        }
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const localName = node.expression.text;
      const binding = localBindings.get(localName);
      const args = node.arguments ?? [];
      const hasSpread = args.some((arg) => ts.isSpreadElement(arg));
      const callArgCount = hasSpread ? undefined : args.length;
      collector.add({
        symbolName: binding?.exportedName ?? localName,
        ...(callArgCount !== undefined ? { callArgCount } : {}),
        ...(binding !== undefined ? { importSpecifier: binding.importSpecifier } : {}),
        line: getOneBasedLine(sourceFile, node.getStart(sourceFile)),
      });
    } else if (
      ts.isPropertyAccessExpression(node) &&
      !(ts.isCallExpression(node.parent) && node.parent.expression === node)
    ) {
      const memberName = node.name.text;
      const line = getOneBasedLine(sourceFile, node.getStart(sourceFile));
      if (ts.isIdentifier(node.expression)) {
        const objName = node.expression.text;
        const nsSpec = namespaceImports.get(objName);
        if (nsSpec !== undefined) {
          collector.add({
            symbolName: memberName,
            importSpecifier: nsSpec,
            line,
          });
        } else {
          const objBinding = localBindings.get(objName);
          collector.add({
            symbolName: objBinding?.exportedName ?? objName,
            memberName,
            ...(objBinding !== undefined
              ? { importSpecifier: objBinding.importSpecifier }
              : {}),
            line,
          });
        }
      } else {
        collector.add({
          symbolName: memberName,
          memberName,
          line,
        });
      }
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const memberName =
        node.propertyName !== undefined && ts.isIdentifier(node.propertyName)
          ? node.propertyName.text
          : ts.isIdentifier(node.name)
            ? node.name.text
            : undefined;
      if (memberName !== undefined) {
        collector.add({
          symbolName: memberName,
          memberName,
          line: getOneBasedLine(sourceFile, node.getStart(sourceFile)),
        });
      }
    } else if (ts.isPropertyAssignment(node)) {
      const memberName = getPropertyNameText(node.name);
      if (memberName !== undefined) {
        collector.add({
          symbolName: memberName,
          memberName,
          line: getOneBasedLine(sourceFile, node.getStart(sourceFile)),
        });
      }
    } else if (ts.isShorthandPropertyAssignment(node)) {
      const memberName = node.name.text;
      collector.add({
        symbolName: memberName,
        memberName,
        line: getOneBasedLine(sourceFile, node.getStart(sourceFile)),
      });
    } else if (ts.isTypeReferenceNode(node)) {
      const rightName = getRightmostQualifiedName(node.typeName);
      const leftName = getLeftmostQualifiedName(node.typeName);
      const nsSpec =
        ts.isQualifiedName(node.typeName) ? namespaceImports.get(leftName) : undefined;
      const binding = nsSpec === undefined ? localBindings.get(rightName) : undefined;
      collector.add({
        symbolName: binding?.exportedName ?? rightName,
        ...(nsSpec !== undefined
          ? { importSpecifier: nsSpec }
          : binding !== undefined
            ? { importSpecifier: binding.importSpecifier }
            : {}),
        line: getOneBasedLine(sourceFile, node.getStart(sourceFile)),
      });
    }

    ts.forEachChild(node, visit);
  };

  ts.forEachChild(sourceFile, visit);
  return collector.build();
}

function collectBalancedCalls(
  masked: string,
  keywords: ReadonlySet<string>,
  declPrefixRe: RegExp,
  collector: ReferenceCollector,
  getLine: (offset: number) => number,
  aliases?: ReadonlyMap<string, ImportBinding>,
): void {
  const callHeadRe = /\b([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/gu;
  for (const match of masked.matchAll(callHeadRe)) {
    const rawName = match[1];
    if (rawName === undefined || keywords.has(rawName)) {
      continue;
    }
    const matchStart = match.index ?? 0;
    const prefix = masked.slice(Math.max(0, matchStart - 40), matchStart);
    if (declPrefixRe.test(prefix)) {
      continue;
    }
    const openParenIdx = masked.indexOf('(', matchStart + rawName.length);
    if (openParenIdx < 0) {
      continue;
    }
    const closeParenIdx = findMatchingDelimiter(masked, openParenIdx, '(', ')');
    if (closeParenIdx < 0) {
      continue;
    }
    const argBody = masked.slice(openParenIdx + 1, closeParenIdx);
    const args = splitTopLevelParams(argBody);
    const hasSpread = args.some((arg) => arg.startsWith('*') || arg.startsWith('...'));
    const callArgCount = hasSpread ? undefined : args.length;
    const line = getLine(matchStart);

    // Check if preceded by `<obj>.`
    const dotBeforeMatch = /([A-Za-z_][A-Za-z0-9_]*)[ \t]*\.[ \t]*$/u.exec(prefix);
    if (dotBeforeMatch?.[1] !== undefined) {
      const objName = dotBeforeMatch[1];
      const objBinding = aliases?.get(objName);
      collector.add({
        symbolName: objBinding?.exportedName ?? objName,
        memberName: rawName,
        ...(callArgCount !== undefined ? { callArgCount } : {}),
        ...(objBinding !== undefined ? { importSpecifier: objBinding.importSpecifier } : {}),
        line,
      });
      // Also emit unqualified symbol call in case it was accessed via module namespace (e.g. mod.fn())
      collector.add({
        symbolName: rawName,
        ...(callArgCount !== undefined ? { callArgCount } : {}),
        ...(objBinding !== undefined ? { importSpecifier: objBinding.importSpecifier } : {}),
        line,
      });
    } else {
      const binding = aliases?.get(rawName);
      collector.add({
        symbolName: binding?.exportedName ?? rawName,
        ...(callArgCount !== undefined ? { callArgCount } : {}),
        ...(binding !== undefined ? { importSpecifier: binding.importSpecifier } : {}),
        line,
      });
    }
  }
}

function extractSwiftReferences(
  filePath: string,
  content: string,
): readonly SymbolReferenceRecord[] {
  const masked = maskCStyleCommentsAndStrings(content);
  const getLine = createLineNumberLookup(masked);
  const collector = new ReferenceCollector(filePath);

  collectBalancedCalls(
    masked,
    SWIFT_KEYWORDS,
    /(?:func|class|struct|enum|protocol|actor|init)[ \t]+(?:<[^>]+>[ \t]*)?$/u,
    collector,
    getLine,
  );

  const memberAccessRe = /\b([A-Za-z_][A-Za-z0-9_]*)[ \t]*\.[ \t]*([A-Za-z_][A-Za-z0-9_]*)\b/gu;
  for (const match of masked.matchAll(memberAccessRe)) {
    const objName = match[1];
    const memberName = match[2];
    if (objName !== undefined && memberName !== undefined && !SWIFT_KEYWORDS.has(memberName)) {
      collector.add({
        symbolName: objName,
        memberName,
        line: getLine(match.index ?? 0),
      });
    }
  }

  const typeRefRe = /\b([A-Z][A-Za-z0-9_]*)\b/gu;
  for (const match of masked.matchAll(typeRefRe)) {
    const typeName = match[1];
    if (typeName !== undefined && !SWIFT_KEYWORDS.has(typeName)) {
      collector.add({
        symbolName: typeName,
        line: getLine(match.index ?? 0),
      });
    }
  }

  return collector.build();
}

function extractPythonReferences(
  filePath: string,
  content: string,
): readonly SymbolReferenceRecord[] {
  const masked = maskPythonCommentsAndStrings(content);
  const getLine = createLineNumberLookup(masked);
  const collector = new ReferenceCollector(filePath);
  const aliases = new Map<string, ImportBinding>();

  // `from mod import A, B as C`
  const fromImportRe = /^[ \t]*from[ \t]+([A-Za-z0-9_.]+)[ \t]+import[ \t]+([^\n#]+)/gmu;
  for (const match of masked.matchAll(fromImportRe)) {
    const importSpecifier = match[1];
    const clause = match[2];
    if (importSpecifier === undefined || clause === undefined) {
      continue;
    }
    const line = getLine(match.index ?? 0);
    const cleanClause = clause.replace(/[()]/gu, '');
    for (const part of cleanClause.split(',')) {
      const item = part.trim();
      if (item.length === 0 || item === '*') {
        continue;
      }
      const asMatch = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(
        item,
      );
      const exportedName = asMatch?.[1] ?? item;
      const localName = asMatch?.[2] ?? exportedName;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(exportedName)) {
        continue;
      }
      aliases.set(localName, { exportedName, importSpecifier });
      collector.add({
        symbolName: exportedName,
        importSpecifier,
        line,
      });
    }
  }

  // `import mod as m`
  const plainImportRe = /^[ \t]*import[ \t]+([^\n#]+)/gmu;
  for (const match of masked.matchAll(plainImportRe)) {
    const clause = match[1];
    if (clause === undefined) {
      continue;
    }
    const line = getLine(match.index ?? 0);
    for (const part of clause.split(',')) {
      const item = part.trim();
      const asMatch = /^([A-Za-z0-9_.]+)[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(item);
      const moduleName = asMatch?.[1] ?? item;
      const localName = asMatch?.[2] ?? moduleName.split('.').pop() ?? moduleName;
      if (moduleName.length > 0 && localName.length > 0) {
        aliases.set(localName, { exportedName: localName, importSpecifier: moduleName });
        collector.add({
          symbolName: localName,
          importSpecifier: moduleName,
          line,
        });
      }
    }
  }

  collectBalancedCalls(
    masked,
    PYTHON_KEYWORDS,
    /(?:def|class)[ \t]+$/u,
    collector,
    getLine,
    aliases,
  );

  const memberAccessRe = /\b([A-Za-z_][A-Za-z0-9_]*)[ \t]*\.[ \t]*([A-Za-z_][A-Za-z0-9_]*)\b/gu;
  for (const match of masked.matchAll(memberAccessRe)) {
    const objName = match[1];
    const memberName = match[2];
    if (objName !== undefined && memberName !== undefined && !PYTHON_KEYWORDS.has(memberName)) {
      const binding = aliases.get(objName);
      collector.add({
        symbolName: binding?.exportedName ?? objName,
        memberName,
        ...(binding !== undefined ? { importSpecifier: binding.importSpecifier } : {}),
        line: getLine(match.index ?? 0),
      });
    }
  }

  const classRefRe = /\b([A-Z][A-Za-z0-9_]*)\b/gu;
  for (const match of masked.matchAll(classRefRe)) {
    const sym = match[1];
    if (sym !== undefined && !PYTHON_KEYWORDS.has(sym)) {
      const binding = aliases.get(sym);
      collector.add({
        symbolName: binding?.exportedName ?? sym,
        ...(binding !== undefined ? { importSpecifier: binding.importSpecifier } : {}),
        line: getLine(match.index ?? 0),
      });
    }
  }

  return collector.build();
}

// ============================================================================
// Public Adapter Entry Points
// ============================================================================

/**
 * Extracts breaking exported contract changes from before/after file contents
 * using 0-LLM deterministic AST / structured parsing.
 */
export function extractExportedContractChanges(input: {
  readonly filePath: string;
  readonly beforeContent: string;
  readonly afterContent: string;
}): readonly ExportedContractChange[] {
  try {
    const { filePath, beforeContent, afterContent } = input;
    if (beforeContent === afterContent || beforeContent.trim().length === 0) {
      return [];
    }
    const ext = getLowerExtension(filePath);

    if (TS_JS_EXTENSIONS.has(ext)) {
      const beforeMap = extractTsExportMap(filePath, beforeContent, ext);
      const afterMap = extractTsExportMap(filePath, afterContent, ext);
      return diffExportMaps(filePath, beforeMap, afterMap);
    }

    if (ext === '.swift') {
      const beforeMap = extractSwiftExportMap(beforeContent);
      const afterMap = extractSwiftExportMap(afterContent);
      return diffExportMaps(filePath, beforeMap, afterMap);
    }

    if (ext === '.py') {
      const beforeMap = extractPythonExportMap(beforeContent);
      const afterMap = extractPythonExportMap(afterContent);
      return diffExportMaps(filePath, beforeMap, afterMap);
    }

    return [];
  } catch {
    return [];
  }
}

/**
 * Extracts consumer-side symbol imports, calls (with argument counts),
 * property/member accesses, and type references from file content (0-LLM).
 */
export function extractSymbolReferences(input: {
  readonly filePath: string;
  readonly content: string;
}): readonly SymbolReferenceRecord[] {
  try {
    const { filePath, content } = input;
    if (content.trim().length === 0) {
      return [];
    }
    const ext = getLowerExtension(filePath);

    if (TS_JS_EXTENSIONS.has(ext)) {
      return extractTsReferences(filePath, content, ext);
    }

    if (ext === '.swift') {
      return extractSwiftReferences(filePath, content);
    }

    if (ext === '.py') {
      return extractPythonReferences(filePath, content);
    }

    return [];
  } catch {
    return [];
  }
}
