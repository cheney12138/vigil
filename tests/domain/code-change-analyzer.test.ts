import { describe, expect, it } from 'vitest';

import {
  analyzeCodeEdit,
  computeLineDelta,
  extractSymbolsFromCode,
  extractVerificationSummary,
  isNoiseFilePath,
} from '../../src/domain/code-change-analyzer.js';

/**
 * 纯领域单测：0 Token 代码改动分析 + 验证输出摘要。零 I/O、零 LLM、零时钟。
 */

// ============================================================================
// computeLineDelta
// ============================================================================

describe('computeLineDelta', () => {
  it('完全相同的文本没有增删', () => {
    expect(computeLineDelta('a\nb\nc', 'a\nb\nc')).toEqual({ addedLines: 0, removedLines: 0 });
  });

  it('新建文件算纯新增，删除文件算纯删除', () => {
    expect(computeLineDelta(undefined, 'x\ny\nz')).toEqual({ addedLines: 3, removedLines: 0 });
    expect(computeLineDelta('x\ny\nz', undefined)).toEqual({ addedLines: 0, removedLines: 3 });
    expect(computeLineDelta('', '')).toEqual({ addedLines: 0, removedLines: 0 });
  });

  it('尾部追加只算新增，不误报删除', () => {
    expect(computeLineDelta('a\nb\nc', 'a\nb\nc\nd')).toEqual({ addedLines: 1, removedLines: 0 });
  });

  it('中间替换行算 1 增 1 删', () => {
    expect(computeLineDelta('a\nb\nc', 'a\nX\nc')).toEqual({ addedLines: 1, removedLines: 1 });
  });

  it('兼容 CRLF 换行', () => {
    expect(computeLineDelta('a\r\nb', 'a\r\nc')).toEqual({ addedLines: 1, removedLines: 1 });
  });
});

// ============================================================================
// extractSymbolsFromCode
// ============================================================================

describe('extractSymbolsFromCode · TypeScript', () => {
  it('抽出函数 / 接口 / 箭头函数常量名', () => {
    const code = [
      'export function computeLineDelta(oldText: string, newText: string) {',
      '  return 0;',
      '}',
      'export interface TurnTimelineStep {',
      '  readonly id: string;',
      '}',
      'const buildWave = (sessions: string[]) => sessions.length;',
    ].join('\n');
    const symbols = extractSymbolsFromCode(code);
    expect(symbols).toContain('computeLineDelta');
    expect(symbols).toContain('TurnTimelineStep');
    expect(symbols).toContain('buildWave');
  });

  it('跳过注释行与关键字噪声', () => {
    expect(extractSymbolsFromCode('// function fake() {}')).toEqual([]);
    expect(extractSymbolsFromCode('')).toEqual([]);
  });
});

describe('extractSymbolsFromCode · Swift', () => {
  it('抽出 struct / class / func 名', () => {
    const code = [
      'public struct AgentLogoView: View {',
      '    private func drawShield() {',
      '    }',
      '}',
      'final class WaveStore: ObservableObject {',
    ].join('\n');
    const symbols = extractSymbolsFromCode(code);
    expect(symbols).toContain('AgentLogoView');
    expect(symbols).toContain('drawShield');
    expect(symbols).toContain('WaveStore');
  });
});

describe('extractSymbolsFromCode · Python', () => {
  it('抽出 def / class 名', () => {
    const code = ['class WaveBuilder:', '    def build_wave(self, items):', '        return items'].join(
      '\n',
    );
    const symbols = extractSymbolsFromCode(code);
    expect(symbols).toContain('WaveBuilder');
    expect(symbols).toContain('build_wave');
  });
});

describe('analyzeCodeEdit', () => {
  it('同时给出增删行数与触达符号', () => {
    const analysis = analyzeCodeEdit(
      'export function oldName() {\n  return 1;\n}',
      'export function newName() {\n  return 2;\n}',
    );
    expect(analysis.addedLines).toBe(2);
    expect(analysis.removedLines).toBe(2);
    expect(analysis.changedSymbols).toContain('newName');
    expect(analysis.changedSymbols).toContain('oldName');
  });
});

// ============================================================================
// isNoiseFilePath
// ============================================================================

describe('isNoiseFilePath', () => {
  it('过滤临时截图 / 缓存 / 子任务产物', () => {
    expect(isNoiseFilePath('/tmp/h1_ov.png')).toBe(true);
    expect(isNoiseFilePath('/var/folders/xy/T/tmp123.png')).toBe(true);
    expect(isNoiseFilePath('/Users/dev/Library/Caches/WeType/dsclp/1.png')).toBe(true);
    expect(isNoiseFilePath('/Users/dev/subagent-artifacts/abc.txt')).toBe(true);
    expect(isNoiseFilePath('/Users/dev/multica_workspaces/ws/abc/workdir/reply.md')).toBe(true);
    expect(isNoiseFilePath('/Users/dev/multica_workspaces/ws/abc/workdir/save.json')).toBe(true);
    expect(isNoiseFilePath('workspace/save.json')).toBe(true);
    expect(isNoiseFilePath('/Users/dev/tasks/workspace/delivery.md')).toBe(true);
    expect(isNoiseFilePath('/Users/dev/tasks/workdir/.agent_context/meta.json')).toBe(true);
    expect(isNoiseFilePath('')).toBe(true);
  });

  it('项目真实源码路径必须保留', () => {
    expect(isNoiseFilePath('pages/Index.jsx')).toBe(false);
    expect(isNoiseFilePath('src/domain/work-wave.ts')).toBe(false);
    expect(isNoiseFilePath('docs/reply.md')).toBe(false);
    expect(isNoiseFilePath('src/save.json')).toBe(false);
    expect(isNoiseFilePath('docs/save.json')).toBe(false);
    expect(isNoiseFilePath('/Users/dev/multica_workspaces/ws/abc/workdir/验证记录-v1.md')).toBe(
      false,
    );
    expect(isNoiseFilePath('/Users/dev/agent-pulse/macos/AgentPulse/AgentLogoView.swift')).toBe(
      false,
    );
  });
});

// ============================================================================
// extractVerificationSummary
// ============================================================================

describe('extractVerificationSummary', () => {
  it('vitest 通过数抽成「测试 N 项通过」', () => {
    expect(
      extractVerificationSummary(' Test Files  2 passed (2)\n      Tests  3 passed (3)', false),
    ).toBe('测试 2 项通过');
    expect(extractVerificationSummary('Tests  3 passed (3)', false)).toBe('测试 3 项通过');
  });

  it('swift test 结果抽成通过 / 失败句', () => {
    expect(
      extractVerificationSummary('Executed 12 tests, with 0 failures (0 unexpected)', false),
    ).toBe('Swift 测试 12/12 通过');
    expect(
      extractVerificationSummary('Executed 12 tests, with 2 failures (0 unexpected)', false),
    ).toBe('Swift 测试 2/12 失败');
  });

  it('构建成功识别', () => {
    expect(extractVerificationSummary('Built app bundle: /tmp/AgentPulse.app', false)).toBe(
      '构建成功',
    );
  });

  it('TS 报错只留第一行真实错误（并剥 ANSI）', () => {
    const output = [
      '\u001b[31m> tsc --noEmit\u001b[0m',
      "src/domain/types.ts(10,3): error TS2339: Property 'x' does not exist on type 'Y'.",
      'Command exited with code 1',
    ].join('\n');
    const summary = extractVerificationSummary(output, true);
    expect(summary).toContain('TS2339');
    expect(summary).not.toContain('\u001b');
    expect(summary!.length).toBeLessThanOrEqual(88);
  });

  it('fast_run_checks 全通过输出「N/N 项检查通过」，部分失败绝不误报通过', () => {
    expect(extractVerificationSummary('Duration: 5s\nChecks: 3/3 passed (wall: 5000ms)', false)).toBe(
      '3/3 项检查通过',
    );
    expect(
      extractVerificationSummary('Duration: 48s\nChecks: 1/2 passed, 1 failed (wall: 47497ms)', false),
    ).toBe('1/2 项检查失败');
    expect(
      extractVerificationSummary(
        'Duration: 48s\nChecks: 1/2 passed, 1 failed (wall: 47497ms)\n## [FAIL (exit 1) 47497ms] vitest-full',
        true,
      ),
    ).toContain('[FAIL (exit 1)');
  });

  it('没有可用信号时返回 undefined，绝不编造', () => {
    expect(extractVerificationSummary(undefined, false)).toBeUndefined();
    expect(extractVerificationSummary('   ', false)).toBeUndefined();
    expect(extractVerificationSummary('random chatter', false)).toBeUndefined();
  });
});
