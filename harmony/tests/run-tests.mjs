#!/usr/bin/env node
// 协议与纯逻辑单元测试（无需 HarmonyOS 设备）：
//  1. 把 entry/src/main/ets 下的纯逻辑 .ets 复制成 .ts；
//  2. 用 DevEco Studio 自带的 TypeScript 编译器编译成 CommonJS（自动剔除类型/接口导入）；
//  3. 用 Node 内置测试运行器执行 tests/protocol.test.ts。
// 用法：node tests/run-tests.mjs        （PB_TS_MODULE 可覆盖 TypeScript 路径）
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const harmonyRoot = resolve(here, '..');
const etsRoot = join(harmonyRoot, 'entry/src/main/ets');

const PURE_MODULES = [
  'phonebridge/protocol/ProtocolError.ets',
  'phonebridge/protocol/Utf8.ets',
  'phonebridge/protocol/Sha256.ets',
  'phonebridge/protocol/VirtualPath.ets',
  'phonebridge/protocol/HttpRange.ets',
  'phonebridge/protocol/Types.ets',
  'phonebridge/protocol/Dtos.ets',
  'phonebridge/protocol/ScreenTypes.ets',
  'phonebridge/protocol/CastProtocol.ets',
  'phonebridge/protocol/DiscoveryProtocol.ets',
  'phonebridge/protocol/BleRendezvous.ets',
  'phonebridge/protocol/HttpParse.ets',
  'phonebridge/protocol/PairingKdf.ets',
  'phonebridge/protocol/AuditLog.ets',
  'phonebridge/protocol/TextCodec.ets',
  'phonebridge/protocol/StoreZip.ets',
  'phonebridge/protocol/FileIndex.ets',
  'phonebridge/protocol/FileSecurityRule.ets',
  'phonebridge/protocol/ProtocolRouter.ets',
  'phonebridge/service/WriteApprovalManager.ets',
  'phonebridge/service/LinkStatus.ets',
  'phonebridge/model/HomeModel.ets',
  'phonebridge/model/DeveloperModel.ets',
  'phonebridge/storage/FileNaming.ets',
  'phonebridge/storage/SharedRoots.ets'
];

const TS_CANDIDATES = [
  process.env.PB_TS_MODULE,
  'C:/Program Files/Huawei/DevEco Studio/sdk/default/openharmony/ets/build-tools/ets-loader/node_modules/typescript',
  'D:/deveco/DevEco Studio/sdk/default/openharmony/ets/build-tools/ets-loader/node_modules/typescript',
  'C:/Program Files/Huawei/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript',
  'D:/deveco/DevEco Studio/tools/hvigor/hvigor/node_modules/typescript',
  'typescript'
].filter(Boolean);

function loadTypeScript() {
  const require = createRequire(import.meta.url);
  for (const cand of TS_CANDIDATES) {
    try {
      return { ts: require(cand), from: cand };
    } catch (e) {
      // try next
    }
  }
  throw new Error('找不到 TypeScript 编译器；请设置 PB_TS_MODULE 指向 typescript 包目录');
}

const { ts, from } = loadTypeScript();
const tmp = mkdtempSync(join(tmpdir(), 'phonebridge-harmony-test-'));
try {
  const sources = [];
  for (const rel of PURE_MODULES) {
    const dest = join(tmp, 'src', rel.replace(/\.ets$/, '.ts'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(join(etsRoot, rel), 'utf8'));
    sources.push(dest);
  }
  const testDest = join(tmp, 'src/tests/protocol.test.ts');
  mkdirSync(dirname(testDest), { recursive: true });
  // 仓库内测试文件以真实相对路径引用 .ets 模块；复制到临时目录后模块位于 src/phonebridge 下
  const testSrc = readFileSync(join(here, 'protocol.test.ts'), 'utf8')
    .replaceAll('../entry/src/main/ets/phonebridge/', '../phonebridge/');
  writeFileSync(testDest, testSrc);
  sources.push(testDest);

  const shims = join(tmp, 'src/shims.d.ts');
  writeFileSync(shims,
    "declare module 'node:assert/strict';\n" +
    "declare module 'node:crypto';\n" +
    "declare module 'node:test';\n");

  const outDir = join(tmp, 'out');
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    esModuleInterop: true,
    allowJs: false,
    strict: false,
    skipLibCheck: true,
    noEmitOnError: true,
    outDir,
    rootDir: join(tmp, 'src'),
    types: []
  };
  const program = ts.createProgram([...sources, shims], options);
  const emit = program.emit();
  const diags = ts.getPreEmitDiagnostics(program).concat(emit.diagnostics);
  const severe = diags.filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (severe.length > 0) {
    for (const d of severe) {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
      if (d.file && d.start !== undefined) {
        const pos = d.file.getLineAndCharacterOfPosition(d.start);
        console.error(`${d.file.fileName}:${pos.line + 1}:${pos.character + 1} ${msg}`);
      } else {
        console.error(msg);
      }
    }
    console.error('\nTypeScript compilation failed (' + severe.length + ' errors)');
    process.exit(1);
  }

  console.log(`[run-tests] compiled with TypeScript ${ts.version} (${from})`);
  const res = spawnSync(process.execPath, ['--test', join(outDir, 'tests/protocol.test.js')], {
    cwd: outDir,
    stdio: 'inherit',
    env: { ...process.env }
  });
  if (res.status !== 0) {
    console.error('\nTESTS FAILED (exit ' + res.status + ')');
    process.exitCode = 1;
  }
} finally {
  if (!process.env.PB_KEEP_TMP) {
    rmSync(tmp, { recursive: true, force: true });
  } else {
    console.log('temp kept at', tmp);
  }
}
