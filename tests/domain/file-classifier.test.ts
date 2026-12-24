import { describe, expect, it } from 'vitest';

import {
  classifyFilePath,
  isStructuredSyntaxCheckPath,
  toFileChangeCategory,
} from '../../src/domain/index.js';

describe('classifyFilePath · L0~L5 文件角色与正交谓词', () => {
  it('L0: 噪音与临时路径归类为 noise，全部开关关闭', () => {
    const noisePaths = [
      '',
      '   ',
      '/tmp/debug.ts',
      '/var/folders/xy/T/temp.json',
      '/Users/dev/.gemini/antigravity/brain/123/scratch/x.ts',
      'artifacts/shot.png',
    ];
    for (const filePath of noisePaths) {
      const cls = classifyFilePath(filePath);
      expect(cls.role, filePath).toBe('noise');
      expect(cls.fileCategory, filePath).toBe('data_or_doc');
      expect(cls.verificationRequirement, filePath).toBe('none');
      expect(cls.isVisibleChange, filePath).toBe(false);
      expect(cls.isGitDiscoverable, filePath).toBe(false);
      expect(cls.participatesInConflict, filePath).toBe(false);
      expect(cls.countsForDefaultDeliveryGate, filePath).toBe(false);
    }
  });

  it('优先级1: 测试快照 __snapshots__ 与 .snap 永不豁免，归类为 source_code', () => {
    const snap = classifyFilePath('tests/__snapshots__/card.test.ts.snap');
    expect(snap.role).toBe('source_code');
    expect(snap.fileCategory).toBe('source');
    expect(snap.isTestFile).toBe(true);
    expect(snap.countsForDefaultDeliveryGate).toBe(true);

    const rawSnap = classifyFilePath('__snapshots__/a.snap');
    expect(rawSnap.role).toBe('source_code');
    expect(rawSnap.countsForDefaultDeliveryGate).toBe(true);
  });

  it('优先级2: fixtures/mocks/testdata/examples/src/test/resources 内的配置文件绝不当作 build_manifest', () => {
    const fixtureCases = [
      'fixtures/package.json',
      'tests/__fixtures__/pom.xml',
      'mocks/tsconfig.json',
      'testdata/Cargo.toml',
      'examples/package.json',
      'src/test/resources/application.yml',
    ];
    for (const filePath of fixtureCases) {
      const cls = classifyFilePath(filePath);
      expect(cls.role, filePath).toBe('data_or_asset');
      expect(cls.fileCategory, filePath).toBe('data_or_doc');
      expect(cls.isHighImpactConfig, filePath).toBe(false);
      expect(cls.isTestFile, filePath).toBe(true);
      expect(cls.isVisibleChange, filePath).toBe(true);
      expect(cls.isGitDiscoverable, filePath).toBe(true);
      expect(cls.participatesInConflict, filePath).toBe(true);
      expect(cls.countsForDefaultDeliveryGate, filePath).toBe(false);
    }

    // 但 fixtures 目录下的真实源码文件仍走源码门禁
    const fixtureCode = classifyFilePath('fixtures/helper.ts');
    expect(fixtureCode.role).toBe('source_code');
    expect(fixtureCode.countsForDefaultDeliveryGate).toBe(true);
  });

  it('优先级3: 覆盖 15+ 种 lockfile 与构建产物，可见但不参与 Git 发现/冲突/编译门禁', () => {
    const lockfiles = [
      'package-lock.json',
      'npm-shrinkwrap.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'bun.lock',
      'bun.lockb',
      'Package.resolved',
      'Cargo.lock',
      'poetry.lock',
      'uv.lock',
      'Pipfile.lock',
      'go.sum',
      'go.work.sum',
      'Podfile.lock',
      'Gemfile.lock',
      'composer.lock',
      'flake.lock',
      'gradle.lockfile',
      '.terraform.lock.hcl',
      'packages.lock.json',
      'custom.lock',
      'dist/bundle.js',
      'target/release/app',
      'proto/msg.pb.go',
    ];
    for (const filePath of lockfiles) {
      const cls = classifyFilePath(filePath);
      expect(cls.role, filePath).toBe('lockfile');
      expect(cls.fileCategory, filePath).toBe('data_or_doc');
      expect(cls.isVisibleChange, filePath).toBe(true);
      expect(cls.isGitDiscoverable, filePath).toBe(false);
      expect(cls.participatesInConflict, filePath).toBe(false);
      expect(cls.countsForDefaultDeliveryGate, filePath).toBe(false);
      expect(cls.participatesInSecretScan, filePath).toBe(false);
    }
  });

  it('纯文档与 IDE 元数据归类为 doc_or_meta', () => {
    const docs = [
      'README.md',
      'AGENTS.md',
      'docs/ARCHITECTURE.md',
      'docs/schema.json',
      '.vscode/settings.json',
      '.gitignore',
      '.prettierrc',
      'notes.txt',
    ];
    for (const filePath of docs) {
      const cls = classifyFilePath(filePath);
      expect(cls.role, filePath).toBe('doc_or_meta');
      expect(cls.isVisibleChange, filePath).toBe(true);
      expect(cls.isGitDiscoverable, filePath).toBe(false);
      expect(cls.participatesInConflict, filePath).toBe(false);
      expect(cls.countsForDefaultDeliveryGate, filePath).toBe(false);
    }
  });

  it('工作流数据文件与 workdir 子目录源码路径准确分层', () => {
    const payload = classifyFilePath('workdir/payload.json');
    expect(payload.role).toBe('data_or_asset');
    expect(payload.fileCategory).toBe('data_or_doc');
    expect(payload.needsSyntaxCheck).toBe(true);
    expect(payload.isVisibleChange).toBe(true);
    expect(payload.isGitDiscoverable).toBe(true);
    expect(payload.participatesInConflict).toBe(true);
    expect(payload.countsForDefaultDeliveryGate).toBe(false);

    const flowInput = classifyFilePath('flow_save_input.json');
    expect(flowInput.role).toBe('data_or_asset');
    expect(flowInput.fileCategory).toBe('data_or_doc');
    expect(flowInput.needsSyntaxCheck).toBe(true);
    expect(flowInput.isGitDiscoverable).toBe(true);
    expect(flowInput.participatesInConflict).toBe(true);
    expect(flowInput.countsForDefaultDeliveryGate).toBe(false);

    const workdirCode = classifyFilePath('workdir/repo/a.ts');
    expect(workdirCode.role).toBe('source_code');
    expect(workdirCode.fileCategory).toBe('source');
    expect(workdirCode.techStack).toBe('ts');
    expect(workdirCode.countsForDefaultDeliveryGate).toBe(true);
  });

  it('.env 实文件 vs .env.example 模板文件严格区分高危安全与普通数据', () => {
    for (const realEnv of ['.env', '.env.local', '.env.production']) {
      const cls = classifyFilePath(realEnv);
      expect(cls.role, realEnv).toBe('runtime_or_gate_config');
      expect(cls.fileCategory, realEnv).toBe('config_high_impact');
      expect(cls.isHighImpactConfig, realEnv).toBe(true);
      expect(cls.isSecurityOrGuardConfig, realEnv).toBe(true);
      expect(cls.participatesInSecretScan, realEnv).toBe(true);
      expect(cls.countsForDefaultDeliveryGate, realEnv).toBe(false);
    }

    for (const sampleEnv of ['.env.example', '.env.sample', '.env.template']) {
      const cls = classifyFilePath(sampleEnv);
      expect(cls.role, sampleEnv).toBe('data_or_asset');
      expect(cls.fileCategory, sampleEnv).toBe('data_or_doc');
      expect(cls.isHighImpactConfig, sampleEnv).toBe(false);
      expect(cls.isSecurityOrGuardConfig, sampleEnv).toBe(false);
      expect(cls.participatesInSecretScan, sampleEnv).toBe(false);
      expect(cls.countsForDefaultDeliveryGate, sampleEnv).toBe(false);
    }
  });

  it('高影响运行时/CI 配置（application.yml / .github/workflows/ci.yml / Dockerfile）走 contract_only 与语法校验', () => {
    const appYml = classifyFilePath('src/main/resources/application.yml');
    expect(appYml.role).toBe('runtime_or_gate_config');
    expect(appYml.fileCategory).toBe('config_high_impact');
    expect(appYml.verificationRequirement).toBe('contract_only');
    expect(appYml.isHighImpactConfig).toBe(true);
    expect(appYml.isSecurityOrGuardConfig).toBe(false);
    expect(appYml.needsSyntaxCheck).toBe(true);
    expect(appYml.isGitDiscoverable).toBe(true);
    expect(appYml.participatesInConflict).toBe(true);
    expect(appYml.countsForDefaultDeliveryGate).toBe(false);

    const ciYml = classifyFilePath('.github/workflows/ci.yml');
    expect(ciYml.role).toBe('runtime_or_gate_config');
    expect(ciYml.fileCategory).toBe('config_high_impact');
    expect(ciYml.isHighImpactConfig).toBe(true);
    expect(ciYml.isSecurityOrGuardConfig).toBe(true);
    expect(ciYml.needsSyntaxCheck).toBe(true);
    expect(ciYml.countsForDefaultDeliveryGate).toBe(false);
  });

  it('build_manifest 与 contract_or_ddl 纳入默认编译门禁并保留 inferredConfigStack', () => {
    const pkg = classifyFilePath('package.json');
    expect(pkg.role).toBe('build_manifest');
    expect(pkg.fileCategory).toBe('config_high_impact');
    expect(pkg.techStack).toBeUndefined();
    expect(pkg.inferredConfigStack).toBe('ts');
    expect(pkg.countsForDefaultDeliveryGate).toBe(true);
    expect(pkg.needsSyntaxCheck).toBe(true);

    const pom = classifyFilePath('pom.xml');
    expect(pom.role).toBe('build_manifest');
    expect(pom.inferredConfigStack).toBe('java');
    expect(pom.countsForDefaultDeliveryGate).toBe(true);

    const plist = classifyFilePath('macos/Info.plist');
    expect(plist.role).toBe('build_manifest');
    expect(plist.techStack).toBeUndefined();
    expect(plist.inferredConfigStack).toBe('swift');
    expect(plist.countsForDefaultDeliveryGate).toBe(true);

    const proto = classifyFilePath('proto/service.proto');
    expect(proto.role).toBe('contract_or_ddl');
    expect(proto.fileCategory).toBe('source');
    expect(proto.countsForDefaultDeliveryGate).toBe(true);

    const mapper = classifyFilePath('src/main/resources/UserMapper.xml');
    expect(mapper.role).toBe('contract_or_ddl');
    expect(mapper.fileCategory).toBe('config_high_impact');
    expect(mapper.inferredConfigStack).toBe('java');
    expect(mapper.countsForDefaultDeliveryGate).toBe(true);
  });

  it('辅助函数 toFileChangeCategory 与 isStructuredSyntaxCheckPath 与主分类一致', () => {
    expect(toFileChangeCategory('src/a.ts')).toBe('source');
    expect(toFileChangeCategory('package.json')).toBe('config_high_impact');
    expect(toFileChangeCategory('flow_save_input.json')).toBe('data_or_doc');

    expect(isStructuredSyntaxCheckPath('flow_save_input.json')).toBe(true);
    expect(isStructuredSyntaxCheckPath('application.yml')).toBe(true);
    expect(isStructuredSyntaxCheckPath('pom.xml')).toBe(true);
    expect(isStructuredSyntaxCheckPath('Info.plist')).toBe(true);
    expect(isStructuredSyntaxCheckPath('src/a.ts')).toBe(false);
    expect(isStructuredSyntaxCheckPath('README.md')).toBe(false);
  });
});
