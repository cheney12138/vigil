import { describe, expect, it } from 'vitest';

import { GOLDEN_CASES } from './cases.js';
import { evaluateGoldenSuite, redactDiagnosticText } from './golden-eval.js';

describe('Golden Replay Offline Evaluation Suite (Signal Trust V2)', () => {
  it('passes all >=14 golden scenarios with 0 failures, 0 false positives, and 0 false negatives', () => {
    const report = evaluateGoldenSuite(GOLDEN_CASES);

    expect(report.total).toBeGreaterThanOrEqual(14);
    expect(report.failed).toBe(0);
    expect(report.falsePositives).toBe(0);
    expect(report.falseNegatives).toBe(0);
    expect(report.passed).toBe(report.total);
  });

  for (const goldenCase of GOLDEN_CASES) {
    it(`[${goldenCase.category}] ${goldenCase.id}: ${goldenCase.title}`, () => {
      const report = evaluateGoldenSuite([goldenCase]);
      const result = report.results[0];
      expect(result).toBeDefined();
      expect(result?.failures).toEqual([]);
      expect(result?.falsePositive).toBe(false);
      expect(result?.falseNegative).toBe(false);
      expect(result?.passed).toBe(true);
    });
  }

  describe('redactDiagnosticText', () => {
    it('scrubs macOS user paths, bearer tokens, API keys, and long hex/token strings deterministically', () => {
      const sample = [
        'cwd=/Users/alice/work/secret-repo/src/index.ts',
        'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc123def456.sig789',
        'OPENAI_KEY=sk-proj-abc123XYZ9876543210',
        'GITHUB_TOKEN=ghp_1234567890abcdefGHIJ',
        'GOOGLE_KEY=AIzaSyD-1234567890abcdefXYZ',
        'sha=0123456789abcdef0123456789abcdef01234567',
        'opaque=tok9876543210ABCDEFGHIJKLMNOPQRSTUVWXYZ1234',
      ].join('\n');

      const redacted = redactDiagnosticText(sample);

      expect(redacted).toContain('cwd=/Users/<redacted>/work/secret-repo/src/index.ts');
      expect(redacted).toContain('Authorization: Bearer <redacted>');
      expect(redacted).toContain('OPENAI_KEY=sk-<redacted>');
      expect(redacted).toContain('GITHUB_TOKEN=ghp_<redacted>');
      expect(redacted).toContain('GOOGLE_KEY=AIza<redacted>');
      expect(redacted).toContain('sha=<redacted-hex>');
      expect(redacted).toContain('opaque=<redacted-token>');

      expect(redacted).not.toContain('alice');
      expect(redacted).not.toContain('eyJhbGci');
      expect(redacted).not.toContain('sk-proj-abc');
      expect(redacted).not.toContain('ghp_1234');
      expect(redacted).not.toContain('AIzaSyD');
      expect(redacted).not.toContain('0123456789abcdef0123456789abcdef');
      expect(redactDiagnosticText(redacted)).toBe(redacted);
    });
  });
});
