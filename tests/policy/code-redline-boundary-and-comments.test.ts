import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  POLICY_SCHEMA_VERSION,
  evaluateCodeRules,
  evaluateCommandGuards,
  evaluateCommentPolicy,
  extractCommentBlocks,
  extractImports,
  isSafeRegexPattern,
  matchGlob,
  matchesForbiddenImport,
  parsePolicyJson,
  type AgentPulsePolicy,
} from '@agentpulse/policy';
import { FsPolicyEvaluator } from '../../src/adapters/policy/fs-policy-loader.js';
import {
  listPersistedPolicyRulesSync,
  upsertCodeRuleSync,
} from '../../src/adapters/policy/fs-policy-writer.js';
import type { WorkWave } from '../../src/domain/types.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-policy-v2-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('import-extractor — 5-language 0-Token extraction', () => {
  it('Java / Kotlin: 识别 import / static / 通配符 / alias 并跳过注释与字符串', () => {
    const javaSrc = [
      'package com.company.domain;',
      '// import com.company.infra.FakeComment;',
      '/* import com.company.infra.BlockFake; */',
      'import java.util.List;',
      'import static com.company.infra.DbHelper.query;',
      'import com.company.infra.dao.*;',
      'class Foo { String s = "import com.company.infra.InString;"; }',
    ].join('\n');
    const javaImports = extractImports('src/main/java/com/company/domain/Foo.java', javaSrc);
    expect(javaImports.map((i) => i.target)).toEqual([
      'java.util.List',
      'com.company.infra.DbHelper.query',
      'com.company.infra.dao.*',
    ]);
    expect(javaImports[1]?.line).toBe(5);
    expect(matchesForbiddenImport(javaImports[0]!, ['com.company.infra.*'])).toBeUndefined();
    expect(matchesForbiddenImport(javaImports[1]!, ['com.company.infra.*'])).toBe('com.company.infra.*');
    expect(matchesForbiddenImport(javaImports[2]!, ['*.dao.*'])).toBe('*.dao.*');

    const ktSrc = [
      'import com.company.infra.Repo as MyRepo',
      '/* nested /* comment */ import com.company.infra.Hidden */',
      'import com.company.domain.Model',
    ].join('\n');
    const ktImports = extractImports('src/domain/Service.kt', ktSrc);
    expect(ktImports.map((i) => i.target)).toEqual([
      'com.company.infra.Repo',
      'com.company.domain.Model',
    ]);
  });

  it('TypeScript / JS: 识别静态/多行/re-export/dynamic/require 并归一化相对路径', () => {
    const tsSrc = [
      '// import fs from "node:fs";',
      'import { readFile } from "node:fs";',
      'import {',
      '  AdapterA,',
      '  AdapterB,',
      "} from '../adapters/store.js';",
      "export { helper } from './local.js';",
      "const msg = \"import x from 'node:net'\";",
      "const lazy = () => import('../adapters/lazy.js');",
      "const cp = require('node:child_process');",
      "obj.require('../adapters/ignored.js');",
      "export const value = 1;",
    ].join('\n');

    const imports = extractImports('src/domain/service.ts', tsSrc);
    expect(imports.map((i) => ({ target: i.target, normalizedPath: i.normalizedPath, line: i.line }))).toEqual([
      { target: 'node:fs', normalizedPath: undefined, line: 2 },
      { target: '../adapters/store.js', normalizedPath: 'src/adapters/store.js', line: 3 },
      { target: './local.js', normalizedPath: 'src/domain/local.js', line: 7 },
      { target: '../adapters/lazy.js', normalizedPath: 'src/adapters/lazy.js', line: 9 },
      { target: 'node:child_process', normalizedPath: undefined, line: 10 },
    ]);

    expect(matchesForbiddenImport(imports[0]!, ['node:fs'])).toBe('node:fs');
    expect(matchesForbiddenImport(imports[1]!, ['src/adapters/**'])).toBe('src/adapters/**');
    expect(matchesForbiddenImport(imports[2]!, ['src/adapters/**'])).toBeUndefined();
    expect(matchesForbiddenImport(imports[3]!, ['src/adapters/**'])).toBe('src/adapters/**');
    expect(matchesForbiddenImport(imports[4]!, ['node:child_process'])).toBe('node:child_process');
  });

  it('Python: 识别绝对与相对 import（含多行与 from . import）并跳过字符串与注释', () => {
    const pySrc = [
      '# import infra.secret',
      'import os, sqlite3 as db',
      'from ..infra import client',
      'from . import helper as h',
      'from app.infra.repo import (',
      '    UserRepo,',
      ')',
      'text = """from infra.fake import Nope"""',
    ].join('\n');

    const imports = extractImports('src/domain/sub/handler.py', pySrc);
    expect(imports.map((i) => ({ target: i.target, normalizedPath: i.normalizedPath }))).toEqual([
      { target: 'os', normalizedPath: 'os' },
      { target: 'sqlite3', normalizedPath: 'sqlite3' },
      { target: 'src.domain.infra', normalizedPath: 'src/domain/infra' },
      { target: 'src.domain.sub.helper', normalizedPath: 'src/domain/sub/helper' },
      { target: 'app.infra.repo', normalizedPath: 'app/infra/repo' },
    ]);

    expect(matchesForbiddenImport(imports[2]!, ['src/domain/infra/**'])).toBe('src/domain/infra/**');
    expect(matchesForbiddenImport(imports[4]!, ['app.infra.*'])).toBe('app.infra.*');
    expect(matchesForbiddenImport(imports[0]!, ['app.infra.*'])).toBeUndefined();
  });

  it('Swift: 识别 @testable / 访问控制 / 类型 import', () => {
    const swiftSrc = [
      '// import UIKit',
      'import Foundation',
      '@testable import MyInfra',
      'import struct MyData.Record',
      'public import SwiftUI',
    ].join('\n');

    const imports = extractImports('Sources/Domain/Core.swift', swiftSrc);
    expect(imports.map((i) => i.target)).toEqual([
      'Foundation',
      'MyInfra',
      'MyData.Record',
      'SwiftUI',
    ]);
    expect(matchesForbiddenImport(imports[1]!, ['MyInfra'])).toBe('MyInfra');
    expect(matchesForbiddenImport(imports[2]!, ['MyData'])).toBe('MyData');
    expect(matchesForbiddenImport(imports[0]!, ['UIKit'])).toBeUndefined();
  });

  it('Go: 识别单行与多行 import（含别名剥离）', () => {
    const goSrc = [
      'package domain',
      'import "fmt"',
      'import (',
      '    // "database/sql"',
      '    _ "github.com/lib/pq"',
      '    db "database/sql"',
      '    "myrepo/internal/domain/model"',
      ')',
    ].join('\n');

    const imports = extractImports('internal/domain/service.go', goSrc);
    expect(imports.map((i) => i.target)).toEqual([
      'fmt',
      'github.com/lib/pq',
      'database/sql',
      'myrepo/internal/domain/model',
    ]);
    expect(matchesForbiddenImport(imports[2]!, ['database/sql'])).toBe('database/sql');
    expect(matchesForbiddenImport(imports[1]!, ['github.com/**'])).toBe('github.com/**');
    expect(matchesForbiddenImport(imports[0]!, ['database/sql'])).toBeUndefined();
  });
});

describe('comment-policy — 多语言结构化注释规则与零历史误杀', () => {
  it('默认 mode off 放行所有注释', () => {
    const src = '// random plain comment\nconst x = 1;\n';
    expect(evaluateCommentPolicy('src/a.ts', src, { mode: 'off' }, new Set([1]))).toEqual([]);
  });

  it('默认 scope added_lines_only 且无 addedLineNumbers 时绝不误杀老注释', () => {
    const src = '// legacy comment\nconst x = 1;\n';
    expect(
      evaluateCommentPolicy('src/a.ts', src, { mode: 'structured_only' }),
    ).toEqual([]);
  });

  it('Java: 放行 {@link} / @see / {@inheritDoc} / Javadoc / copyright / URL / 工单号，跳过字符串', () => {
    const src = [
      '// Copyright 2026 Example Corp',
      '/** Handles orders. @param id order id */',
      'class Order {',
      '  String url = "// not a comment";',
      '  // See {@link PaymentService} for retries',
      '  void a() {}',
      '  // @see AccountService',
      '  void b() {}',
      '  // {@inheritDoc}',
      '  void c() {}',
      '  // PROJ-42: workaround',
      '  void d() {}',
      '  // https://example.com/rfc/123',
      '  void e() {}',
      '  // increment counter by one',
      '  int count = 0;',
      '}',
    ].join('\n');

    const blocks = extractCommentBlocks('src/Order.java', src);
    expect(blocks.some((b) => b.text.includes('not a comment'))).toBe(false);

    const violations = evaluateCommentPolicy(
      'src/Order.java',
      src,
      { mode: 'structured_only', scope: 'whole_file' },
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(15);
  });

  it('Python: 放行三引号 docstring / Sphinx :class: / shebang / encoding，拦截新增普通 # 注释', () => {
    const src = [
      '#!/usr/bin/env python3',
      '# -*- coding: utf-8 -*-',
      '"""Module summary."""',
      'def run(x):',
      '    """Function doc."""',
      '    url = "# not a comment"',
      '    # See :class:`MyService` for details',
      '    y = x + 1',
      '    # plain note without ref',
      '    return y',
    ].join('\n');

    const violations = evaluateCommentPolicy(
      'src/worker.py',
      src,
      { mode: 'structured_only', scope: 'whole_file' },
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(9);

    // Turning off allowDocstrings flags docstrings too
    const docViolations = evaluateCommentPolicy(
      'src/worker.py',
      src,
      { mode: 'structured_only', allowDocstrings: false, scope: 'whole_file' },
    );
    expect(docViolations.some((v) => v.line === 3)).toBe(true);
    expect(docViolations.some((v) => v.line === 5)).toBe(true);
  });

  it('TS/JS: 放行 {@link} / JSDoc / /// <reference / regex literal 不误判为注释', () => {
    const src = [
      '/// <reference types="node" />',
      'const urlRe = /https?:\\/\\/\\S+/g;',
      '/** @param x input */',
      'export function f(x: number) {',
      '  // see {@link otherFn}',
      '  const a = x;',
      '  // old legacy comment',
      '  const b = a;',
      '  // brand new unreferenced comment',
      '  return b;',
      '}',
    ].join('\n');

    // Only line 9 added -> line 7 legacy comment is untouched
    const incremental = evaluateCommentPolicy(
      'src/f.ts',
      src,
      { mode: 'structured_only' },
      new Set([9]),
    );
    expect(incremental).toHaveLength(1);
    expect(incremental[0]?.line).toBe(9);
  });

  it('TS/JS 连续多行注释块以整体判定，任一行含 URL 即整块放行', () => {
    const src = [
      '// Workaround for Safari flexbox bug',
      '// Details: https://bugs.webkit.org/show_bug.cgi?id=12345',
      'const a = 1;',
    ].join('\n');
    expect(
      evaluateCommentPolicy('src/layout.ts', src, { mode: 'structured_only' }, new Set([1])),
    ).toEqual([]);
  });

  it('Swift: 放行 DocC ``Symbol`` / - SeeAlso: / /// - Parameter / // MARK:', () => {
    const src = [
      '// MARK: - Lifecycle',
      '/// Runs task.',
      '/// - Parameter id: identifier',
      'func run(id: String) {',
      '  // Uses ``TaskRunner``',
      '  let a = id',
      '  // - SeeAlso: stop()',
      '  let b = a',
      '  // redundant comment',
      '  _ = b',
      '}',
    ].join('\n');

    const violations = evaluateCommentPolicy(
      'Sources/App/Runner.swift',
      src,
      { mode: 'structured_only', scope: 'whole_file' },
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(9);
  });

  it('Go: 放行 //go: 指令、导出函数 GoDoc 注释及 [Pkg.Sym] 链接', () => {
    const src = [
      '//go:build linux',
      'package app',
      '// Run executes the worker loop.',
      'func Run() {',
      '    // delegates to [net.Dialer]',
      '    x := 1',
      '    // unreferenced note',
      '    _ = x',
      '}',
    ].join('\n');

    const violations = evaluateCommentPolicy(
      'pkg/app/run.go',
      src,
      { mode: 'structured_only', scope: 'whole_file' },
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(7);
  });

  it('支持自定义 issueRefPattern', () => {
    const src = '// MT-9910 reason\nconst a = 1;\n// PROJ-1 reason\nconst b = 2;\n';
    const violations = evaluateCommentPolicy(
      'src/a.ts',
      src,
      { mode: 'structured_only', issueRefPattern: '\\bMT-\\d+\\b', scope: 'whole_file' },
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(3);
  });
});

describe('parser / evaluator / fs-policy-loader / fs-policy-writer v2 兼容', () => {
  it('POLICY_SCHEMA_VERSION 保持 1 且向后兼容旧版规则', () => {
    expect(POLICY_SCHEMA_VERSION).toBe(1);
    const parsed = parsePolicyJson(
      JSON.stringify({
        version: 1,
        codeRules: [
          {
            id: 'legacy',
            files: ['src/**'],
            forbidPattern: 'eval\\(',
            severity: 'red',
            reason: 'no eval',
          },
          {
            id: 'arch-boundary',
            files: ['src/domain/**'],
            forbidImportsFrom: ['src/adapters/**', 'node:fs'],
            severity: 'red',
            reason: '纯领域层禁引适配层',
          },
          {
            id: 'comments',
            files: ['src/**/*.ts'],
            commentPolicy: {
              mode: 'structured_only',
              allowUrls: true,
              allowIssueRefs: true,
              allowLanguageDocLinks: true,
              allowDocstrings: true,
              scope: 'added_lines_only',
            },
            severity: 'amber',
            reason: '仅允许结构化注释',
          },
        ],
      }),
    );

    expect(parsed.codeRules).toHaveLength(3);
    expect(parsed.codeRules[1]?.forbidImportsFrom).toEqual(['src/adapters/**', 'node:fs']);
    expect(parsed.codeRules[2]?.commentPolicy?.scope).toBe('added_lines_only');
  });

  it('evaluateCodeRules 同时支持 forbidImportsFrom 与 commentPolicy', () => {
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      deliveryContracts: [],
      codeRules: [
        {
          id: 'domain-boundary',
          files: ['src/domain/**'],
          forbidImportsFrom: ['src/adapters/**', 'node:fs'],
          severity: 'red',
          reason: '领域层禁引外部依赖',
        },
        {
          id: 'comment-check',
          files: ['src/domain/**'],
          commentPolicy: { mode: 'structured_only' },
          severity: 'amber',
          reason: '新增注释需含结构化引用',
        },
      ],
    };

    const violations = evaluateCodeRules(
      [
        {
          path: 'src/domain/order.ts',
          content: [
            "import { repo } from '../adapters/repo.js';",
            '// just a plain note',
            'export const ok = repo;',
          ].join('\n'),
          addedLineNumbers: new Set([2]),
        },
      ],
      policy,
    );

    expect(violations).toHaveLength(2);
    expect(violations[0]?.ruleId).toBe('domain-boundary');
    expect(violations[0]?.severity).toBe('red');
    expect(violations[1]?.ruleId).toBe('comment-check');
    expect(violations[1]?.severity).toBe('amber');
  });

  it('fs-policy-writer 支持 persist/list/update forbidImportsFrom 与 commentPolicy', async () => {
    const homeDir = await makeTempDir('vigil-writer-home-');
    const vigilRoot = await makeTempDir('vigil-writer-root-');
    const repoDir = await makeTempDir('vigil-writer-repo-');

    const res1 = upsertCodeRuleSync({
      scope: 'private_project',
      cwd: repoDir,
      files: ['src/domain/**'],
      forbidImportsFrom: ['src/adapters/**', 'node:fs'],
      severity: 'red',
      reason: '禁止跨层引用',
      homeDir,
      vigilRoot,
    });
    expect(res1.ok).toBe(true);

    const res2 = upsertCodeRuleSync({
      scope: 'private_project',
      cwd: repoDir,
      files: ['src/**/*.java'],
      commentPolicy: {
        mode: 'structured_only',
        allowUrls: true,
        allowIssueRefs: true,
        allowLanguageDocLinks: true,
        allowDocstrings: true,
        scope: 'added_lines_only',
      },
      severity: 'amber',
      reason: 'Java 新增注释需结构化',
      homeDir,
      vigilRoot,
    });
    expect(res2.ok).toBe(true);

    const listed = listPersistedPolicyRulesSync(
      [{ cwd: repoDir, projectName: 'repo' }],
      { homeDir, vigilRoot },
    );
    expect(listed.codeRules).toHaveLength(2);
    const boundary = listed.codeRules.find((r) => r.id === res1.ruleId);
    const comment = listed.codeRules.find((r) => r.id === res2.ruleId);
    expect(boundary?.forbidImportsFrom).toEqual(['src/adapters/**', 'node:fs']);
    expect(comment?.commentPolicy?.mode).toBe('structured_only');
    expect(comment?.commentPolicy?.scope).toBe('added_lines_only');
  });

  it('FsPolicyEvaluator needsContent 覆盖 forbidImportsFrom 与 commentPolicy', async () => {
    const homeDir = await makeTempDir('vigil-loader-home-');
    const vigilRoot = await makeTempDir('vigil-loader-root-');
    const repoDir = await makeTempDir('vigil-loader-repo-');
    await mkdir(path.join(repoDir, 'src', 'domain'), { recursive: true });
    await writeFile(
      path.join(repoDir, 'src', 'domain', 'x.ts'),
      "// legacy comment\nimport { a } from '../adapters/a.js';\nexport const v = a;\n",
      'utf8',
    );
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await writeFile(
      path.join(repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        version: 1,
        codeRules: [
          {
            id: 'boundary',
            files: ['src/domain/**'],
            forbidImportsFrom: ['src/adapters/**'],
            severity: 'red',
            reason: '领域层禁引适配层',
          },
          {
            id: 'comments',
            files: ['src/domain/**'],
            commentPolicy: { mode: 'structured_only' },
            severity: 'amber',
            reason: '新增注释规范',
          },
        ],
      }),
      'utf8',
    );

    const evaluator = new FsPolicyEvaluator({ homeDir, vigilRoot });
    const wave: WorkWave = {
      id: 'w-1',
      mode: 'single_turn',
      title: 'test',
      summary: 'test',
      userPrompt: 'test',
      agentTypes: ['pi'],
      startedAt: 1,
      isRunning: false,
      endedAt: 2,
      runningWorkerCount: 0,
      totalWorkerCount: 1,
      health: 'healthy',
      evidenceLevel: 'verified_pass',
      actionCount: 1,
      mutationCount: 1,
      verifyPassCount: 0,
      verifyFailCount: 0,
      touchedFiles: ['src/domain/x.ts'],
      inspectedFiles: [],
      primarySessionId: 's1',
      dominantPhase: 'verifying',
      microSteps: [],
      workers: [],
      codeChanges: [
        {
          path: 'src/domain/x.ts',
          addedLines: 1,
          removedLines: 0,
          symbols: ['v'],
          editCount: 1,
        },
      ],
    };

    const result = await evaluator.evaluateWave(repoDir, wave);
    expect(result?.codeViolations.map((v) => v.ruleId)).toEqual(['boundary']);
  });

  it('TypeScript 注释包含代理对 Emoji（📎 / ⚠️ / ✅）时不死循环且行号精确', () => {
    const src = [
      '// 📎 附件提示：不要在 domain 引入 I/O',
      '/* ⚠️ 多行说明 ✅ 完成后清理 */',
      "import { readFile } from 'node:fs';",
      '// 📎 再次出现代理对 Emoji ✅',
      "import { helper } from '../adapters/helper.js';",
      'export const run = () => [readFile, helper];',
    ].join('\n');

    const imports = extractImports('src/domain/emoji-comment.ts', src);
    expect(imports.map((imp) => ({ target: imp.target, line: imp.line }))).toEqual([
      { target: 'node:fs', line: 3 },
      { target: '../adapters/helper.js', line: 5 },
    ]);

    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      deliveryContracts: [],
      codeRules: [
        {
          id: 'domain-no-node-io',
          files: ['src/domain/**/*.ts'],
          forbidImportsFrom: ['node:*'],
          ignoreCommentLines: true,
          severity: 'red',
          reason: '领域内核严禁引入 Node I/O',
        },
        {
          id: 'domain-no-adapters',
          files: ['src/domain/**/*.ts'],
          forbidImportsFrom: ['src/adapters/**'],
          ignoreCommentLines: true,
          severity: 'red',
          reason: '领域内核严禁引入适配器依赖',
        },
      ],
    };

    const hits = evaluateCodeRules([{ path: 'src/domain/emoji-comment.ts', content: src }], policy);
    expect(hits.map((h) => ({ ruleId: h.ruleId, line: h.line }))).toEqual([
      { ruleId: 'domain-no-adapters', line: 5 },
      { ruleId: 'domain-no-node-io', line: 3 },
    ]);
  });

  it('全仓棘轮门禁：真实 .agentpulse/rules.json 扫描生产源码保持 0 违规', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const rulesRaw = await readFile(path.join(repoRoot, '.agentpulse', 'rules.json'), 'utf8');
    const policy = parsePolicyJson(rulesRaw);

    expect(policy.parseWarnings ?? []).toEqual([]);
    expect(policy.commandGuards.map((r) => r.id)).toEqual([
      'no-pkill-9',
      'no-adhoc-codesign',
    ]);
    expect(evaluateCommandGuards('pkill -9 node', policy)?.rule.id).toBe('no-pkill-9');
    expect(evaluateCommandGuards('pkill -f -9 node', policy)?.rule.id).toBe('no-pkill-9');
    expect(evaluateCommandGuards('pkill -TERM node', policy)).toBeUndefined();
    expect(evaluateCommandGuards('codesign --sign - foo.app', policy)?.rule.id).toBe('no-adhoc-codesign');
    expect(evaluateCommandGuards('codesign -s - foo.app', policy)?.rule.id).toBe('no-adhoc-codesign');
    expect(evaluateCommandGuards('codesign --sign=- foo.app', policy)?.rule.id).toBe('no-adhoc-codesign');
    expect(evaluateCommandGuards('codesign --sign "Vigil Local Dev" foo.app', policy)).toBeUndefined();

    expect(policy.codeRules.map((r) => r.id)).toEqual([
      'domain-no-node-io',
      'ports-pure-contract',
      'adapters-no-app-import',
      'hot-path-no-cold-or-heavy-io',
      'live-tailer-no-sqlite-or-subprocess',
      'macos26-no-blur',
    ]);

    const SKIP_DIRS = new Set(['node_modules', 'dist', '.build', 'build', 'test', 'tests', '__tests__']);
    const collected: Array<{ path: string; content: string }> = [];

    const walk = async (dirAbs: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          await walk(path.join(dirAbs, entry.name));
          continue;
        }
        if (!entry.isFile()) continue;
        const name = entry.name;
        const isProdTs =
          name.endsWith('.ts') &&
          !name.endsWith('.d.ts') &&
          !name.endsWith('.test.ts') &&
          !name.endsWith('.spec.ts');
        const isSwift = name.endsWith('.swift');
        if (!isProdTs && !isSwift) continue;
        const fullPath = path.join(dirAbs, name);
        const relPath = path.relative(repoRoot, fullPath).split(path.sep).join('/');
        const content = await readFile(fullPath, 'utf8');
        collected.push({ path: relPath, content });
      }
    };

    for (const root of ['src', 'packages', 'apps', 'macos/Sources']) {
      await walk(path.join(repoRoot, root));
    }

    expect(collected.length).toBeGreaterThan(200);
    const violations = evaluateCodeRules(collected, policy);
    expect(
      violations.map((v) => `${v.ruleId} @ ${v.filePath}:${v.line ?? 0} — ${v.reason}`),
    ).toEqual([]);
  });

  it('parser 记录无效/不安全/内联标志(?s)正则到 parseWarnings，并放行有界无歧义分组', () => {
    expect(isSafeRegexPattern('\\bpkill\\s+(?:-[A-Za-z]+\\s+){0,8}-9\\b')).toBe(true);
    expect(isSafeRegexPattern('(?s)catch.*logger\\.warn')).toBe(false);
    expect(isSafeRegexPattern('(a+)+')).toBe(false);
    expect(isSafeRegexPattern('(a+){0,8}')).toBe(false);

    const parsed = parsePolicyJson(
      JSON.stringify({
        commandGuards: [
          { id: 'bad-nested', pattern: '(a+)+', action: 'deny', reason: 'nested' },
        ],
        codeRules: [
          { id: 'bad-flag', files: ['**/*.java'], forbidPattern: '(?s)catch.*logger\\.warn', severity: 'red', reason: 'flag' },
        ],
      }),
    );
    expect(parsed.commandGuards).toEqual([]);
    expect(parsed.codeRules).toEqual([]);
    expect(parsed.parseWarnings?.length).toBe(2);
    expect(parsed.parseWarnings?.map((w) => w.id)).toEqual(['bad-nested', 'bad-flag']);
  });

  it('node:* 子路径匹配 + 多语言提取器加固（模板字面量 / Swift 扩展字符串 / Kotlin 反引号 / Python 动态导入与续行）', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const rulesRaw = await readFile(path.join(repoRoot, '.agentpulse', 'rules.json'), 'utf8');
    const policy = parsePolicyJson(rulesRaw);

    const tsSamples = [
      "import { readFile } from 'node:fs/promises';",
      "const m = await import('node:fs/promises');",
      'const m = await import(`node:fs/promises`);',
      "const m = require('node:fs/promises');",
    ];
    for (const sample of tsSamples) {
      const domainHits = evaluateCodeRules([{ path: 'src/domain/sample.ts', content: sample }], policy);
      const portsHits = evaluateCodeRules([{ path: 'src/ports/sample.ts', content: sample }], policy);
      expect(domainHits.map((h) => h.ruleId)).toContain('domain-no-node-io');
      expect(portsHits.map((h) => h.ruleId)).toContain('ports-pure-contract');
    }

    const nestedTpl = [
      'const s = `outer ${`inner`} still outer // not comment`;',
      "import { readFile } from 'node:fs/promises';",
    ].join('\n');
    expect(extractImports('src/domain/tpl.ts', nestedTpl).map((i) => i.target)).toEqual([
      'node:fs/promises',
    ]);

    const swiftExtended = [
      'let a = #"import UIKit"#',
      'let b = ##"escaped \\#" still string import AppKit"##',
      'import Foundation',
    ].join('\n');
    expect(extractImports('Sources/Core.swift', swiftExtended).map((i) => i.target)).toEqual([
      'Foundation',
    ]);

    const ktBacktick = 'import com.company.infra.`in`.Helper\n';
    expect(extractImports('src/Svc.kt', ktBacktick).map((i) => i.target)).toEqual([
      'com.company.infra.in.Helper',
    ]);

    const pyDynamic = [
      'from app.infra import \\',
      '    repo',
      "m1 = importlib.import_module('sqlite3')",
      "m2 = __import__('subprocess')",
      'txt = "importlib.import_module(\'fake\')"',
    ].join('\n');
    const pyImports = extractImports('src/worker.py', pyDynamic);
    expect(pyImports.map((i) => i.target)).toEqual(['app.infra', 'sqlite3', 'subprocess']);
    expect(pyImports[0]?.line).toBe(1);
    expect(pyImports[1]?.line).toBe(3);
    expect(pyImports[2]?.line).toBe(4);
  });

  it('glob 边界：** 仅在路径边界作 globstar 并支持基础字符类 [a-z]', () => {
    expect(matchGlob('a/xb', 'a/**b')).toBe(true);
    expect(matchGlob('a/b', 'a/**b')).toBe(true);
    expect(matchGlob('a/x/yb', 'a/**b')).toBe(false);
    expect(matchGlob('src/foo.ts', 'src/[a-z]*.ts')).toBe(true);
    expect(matchGlob('src/Foo.ts', 'src/[a-z]*.ts')).toBe(false);
    expect(matchGlob('src/abc.ts', 'src/[!0-9]*.ts')).toBe(true);
    expect(matchGlob('src/1abc.ts', 'src/[!0-9]*.ts')).toBe(false);
  });

  it('evaluator：跨行 forbidPattern 不误杀仅修改中间行的存量代码块，支持管道解释器与非捕获组字符串扫描', () => {
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        { id: 'no-pkill-9', pattern: '\\bpkill\\s+-9\\b', action: 'deny', reason: 'no pkill -9' },
      ],
      deliveryContracts: [],
      codeRules: [
        {
          id: 'no-catch-warn',
          files: ['**/*.java'],
          forbidPattern: 'catch\\s*\\([^)]{0,80}\\)\\s*\\{[\\s\\S]{0,200}logger\\.warn\\(',
          severity: 'red',
          reason: '禁止 catch 中打 warn',
        },
        {
          id: 'no-secret-literal',
          files: ['**/*.ts'],
          forbidPattern: '(?:SECRET|PASSWORD)',
          severity: 'red',
          reason: '禁止硬编码敏感词',
        },
      ],
    };

    const beforeJava = [
      'try {',
      '  work();',
      '} catch (Exception e) {',
      '  String x = "old";',
      '  logger.warn("legacy");',
      '}',
    ].join('\n');
    const middleEditedJava = beforeJava.replace('String x = "old";', 'String x = "renamed";');

    // Case B (no beforeContent): only middle line 4 changed -> must NOT fire
    expect(
      evaluateCodeRules(
        [
          {
            path: 'Svc.java',
            content: middleEditedJava,
            addedLineNumbers: new Set([4]),
            restrictForbidToAddedLines: true,
          },
        ],
        policy,
      ),
    ).toEqual([]);

    // Case A (with beforeContent): middle line 4 changed, count unchanged, endLine 5 untouched -> must NOT fire
    expect(
      evaluateCodeRules(
        [
          {
            path: 'Svc.java',
            content: middleEditedJava,
            beforeContent: beforeJava,
            addedLineNumbers: new Set([4]),
            restrictForbidToAddedLines: true,
          },
        ],
        policy,
      ),
    ).toEqual([]);

    // Tail line 5 added -> MUST fire and report line 5 with snippet containing logger.warn
    const addedTailHits = evaluateCodeRules(
      [
        {
          path: 'Svc.java',
          content: middleEditedJava,
          addedLineNumbers: new Set([5]),
          restrictForbidToAddedLines: true,
        },
      ],
      policy,
    );
    expect(addedTailHits).toHaveLength(1);
    expect(addedTailHits[0]?.line).toBe(5);
    expect(addedTailHits[0]?.snippet).toContain('logger.warn');

    // Variable piped to shell/interpreter -> MUST be caught
    expect(evaluateCommandGuards('CMD="pkill -9 foo"; echo $CMD | sh', policy)?.rule.id).toBe('no-pkill-9');
    expect(evaluateCommandGuards('CMD="pkill -9 foo"; printf \'%s\' "$CMD" | bash', policy)?.rule.id).toBe('no-pkill-9');
    expect(evaluateCommandGuards('CMD="pkill -9 foo"; echo $CMD | grep foo', policy)).toBeUndefined();

    // Non-capturing group (?:SECRET|PASSWORD) must NOT blindly mask string literals
    const tsSecret = [
      'const doc = `',
      '# Heading inside template',
      'const k = "SECRET";',
      '`;',
      'export const real = "SECRET";',
    ].join('\n');
    const secretHits = evaluateCodeRules([{ path: 'src/cfg.ts', content: tsSecret }], policy);
    expect(secretHits).toHaveLength(1);
    expect(secretHits[0]?.ruleId).toBe('no-secret-literal');
    // Line 2 `# Heading` must NOT be blanked in TS template literals
    const headingHits = evaluateCodeRules(
      [
        { path: 'src/md.ts', content: 'const t = `\n# MARKER_TOKEN\n`;\n' },
      ],
      {
        version: 1,
        commandGuards: [],
        deliveryContracts: [],
        codeRules: [
          {
            id: 'no-marker',
            files: ['**/*.ts'],
            forbidPattern: 'MARKER_TOKEN',
            severity: 'red',
            reason: 'no marker',
          },
        ],
      },
    );
    expect(headingHits).toHaveLength(1);
    expect(headingHits[0]?.line).toBe(2);
  });

  it('comment-policy：拦截 Go [TODO] 非符号标签与非声明前的无标签 /** fix later */', () => {
    const goSrc = 'package app\nfunc f() {\n  // [TODO] fix later\n  _ = 1\n}\n';
    const goViolations = evaluateCommentPolicy(
      'pkg/app/f.go',
      goSrc,
      { mode: 'structured_only', scope: 'whole_file' },
    );
    expect(goViolations.map((v) => v.line)).toEqual([3]);

    const javaSrc = 'class Foo {\n  void run() {\n    /** fix later */\n    return;\n  }\n}\n';
    const javaViolations = evaluateCommentPolicy(
      'Foo.java',
      javaSrc,
      { mode: 'structured_only', scope: 'whole_file' },
    );
    expect(javaViolations.map((v) => v.line)).toEqual([3]);

    const tsSrc = 'export function f() {\n  /** fix later */\n  return 1;\n}\n';
    const tsViolations = evaluateCommentPolicy(
      'src/f.ts',
      tsSrc,
      { mode: 'structured_only', scope: 'whole_file' },
    );
    expect(tsViolations.map((v) => v.line)).toEqual([2]);
  });
});
