#!/usr/bin/env node
/**
 * 本地构建、签名、公证并装订 macOS DMG（npm run dist:mac-dmg）
 *
 * 仅将产物输出到 dist/，不发布、不修改 package.json 版本号、不碰 GitHub。
 *
 * 用法：
 *   npm run dist:mac-dmg
 *   npm run dist:mac-dmg -- --skip-notarize
 *
 * 环境变量：
 *   TRIUMVIR_SIGN_IDENTITY   签名身份（默认 Developer ID Application: Leslie Huang (BD89BV2WDJ)）
 *   TRIUMVIR_NOTARY_PROFILE  notarytool 钥匙串 profile（默认 triumvir-notary）
 *   TRIUMVIR_SKIP_NOTARIZE   设为 1 跳过公证
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  adHocSignApp,
  findMacSignIdentity,
  getElectronBuilderNoSignConfig,
  getNotaryProfile,
  notarizeAndStapleApp,
  shouldSkipNotarize,
  signAndNotarizeDmg,
  signAppWithDeveloperId,
} from './mac-sign.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts });
}

function parseCliArgs(argv) {
  let skipNotarize = false;
  for (const arg of argv) {
    if (arg === '--skip-notarize') {
      skipNotarize = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法: npm run dist:mac-dmg -- [--skip-notarize]');
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { skipNotarize };
}

function unregisterFromLaunchServices(appPath) {
  if (!existsSync(LSREGISTER)) return;
  try {
    execFileSync(LSREGISTER, ['-u', appPath], { stdio: 'ignore' });
  } catch {
    // 非致命
  }
}

async function main() {
  if (process.platform !== 'darwin') {
    throw new Error('macOS DMG 构建必须在 macOS 本机运行');
  }

  const { skipNotarize } = parseCliArgs(process.argv.slice(2));
  const skipNotarizeEffective = shouldSkipNotarize(skipNotarize);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const version = String(pkg.version);
  const signIdentity = findMacSignIdentity();
  const ebNoSign = getElectronBuilderNoSignConfig();

  console.log(`▸ [macOS DMG] 类型检查与构建 (${version})`);
  run('npm', ['run', '--silent', 'typecheck']);
  run('npm', ['run', 'build']);

  const distDir = join(ROOT, 'dist');
  rmSync(distDir, { recursive: true, force: true });

  console.log('▸ [macOS DMG] electron-builder --mac dir（仅打包不签名）');
  run('npx', ['electron-builder', '--mac', 'dir', ...ebNoSign.args], { env: ebNoSign.env });

  const builtApp = join(distDir, 'mac-arm64', 'Triumvir.app');
  if (!existsSync(builtApp)) {
    throw new Error(`未找到打包结果: ${builtApp}`);
  }

  let appNotarized = false;
  if (signIdentity) {
    console.log(`▸ [macOS DMG] Developer ID 签名与严格校验 (${signIdentity.name} / ${signIdentity.hash})`);
    await signAppWithDeveloperId(builtApp, signIdentity.hash);

    if (skipNotarizeEffective) {
      console.log('▸ [macOS DMG] 跳过 .app 公证（--skip-notarize / TRIUMVIR_SKIP_NOTARIZE）');
    } else {
      console.log(`▸ [macOS DMG] 公证并装订 .app（profile=${getNotaryProfile()}）`);
      notarizeAndStapleApp(builtApp);
      appNotarized = true;
    }
  } else {
    console.log('▸ [macOS DMG] 未检测到 Developer ID，执行 ad-hoc 签名并校验');
    adHocSignApp(builtApp);
  }

  console.log('▸ [macOS DMG] 使用 --prepackaged 生成 DMG');
  run('npx', ['electron-builder', '--mac', 'dmg', `--prepackaged=${builtApp}`, ...ebNoSign.args], {
    env: ebNoSign.env,
  });

  const dmgCandidates = readdirSync(distDir).filter((f) => f.endsWith('.dmg'));
  if (dmgCandidates.length === 0) {
    throw new Error(`未在 ${distDir} 找到生成的 .dmg 文件`);
  }

  const targetDmgName = `Triumvir-${version}-arm64.dmg`;
  const generatedDmg = join(distDir, dmgCandidates[0]);
  const finalDmg = join(distDir, targetDmgName);
  if (generatedDmg !== finalDmg) {
    rmSync(finalDmg, { force: true });
    renameSync(generatedDmg, finalDmg);
  }

  let dmgNotarized = false;
  if (signIdentity) {
    console.log(
      skipNotarizeEffective
        ? '▸ [macOS DMG] 签名 DMG（已跳过公证）'
        : `▸ [macOS DMG] 签名、公证、装订并校验 DMG（profile=${getNotaryProfile()}）`,
    );
    const dmgRes = await signAndNotarizeDmg(finalDmg, {
      identity: signIdentity.hash,
      skipNotarize: skipNotarizeEffective,
    });
    dmgNotarized = dmgRes.notarized;
  }

  unregisterFromLaunchServices(builtApp);

  const dmgMb = (statSync(finalDmg).size / 1024 / 1024).toFixed(1);
  console.log('\n✓ 本地 macOS DMG 构建完成');
  console.log(`  版本: ${version}`);
  console.log(`  签名: ${signIdentity ? signIdentity.name : 'ad-hoc'}`);
  console.log(`  公证: ${appNotarized && dmgNotarized ? '已完成并装订（.app + .dmg）' : '已跳过'}`);
  console.log(`  产物: ${finalDmg} (${dmgMb} MB)`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('✗ macOS DMG 构建失败:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
