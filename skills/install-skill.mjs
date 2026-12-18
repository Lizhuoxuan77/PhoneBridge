#!/usr/bin/env node
// 把配套 Agent skill（skills/phonebridge-control）安装到用户级 skill 目录，
// 让它与 PhoneBridge MCP 配套、对任意项目和会话生效，而不是只属于某个仓库。
//
// 用法：
//   node skills/install-skill.mjs              # 复制到 ~/.workbuddy/skills/phonebridge-control
//   node skills/install-skill.mjs --claude     # 同时复制到 ~/.claude/skills/phonebridge-control
//   node skills/install-skill.mjs --link       # 不复制，建目录链接直接指向仓库源（改源即时生效）
//   node skills/install-skill.mjs --target D   # 安装到自定义 skills 根目录（可重复）
import { cpSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SKILL_NAME = 'phonebridge-control';
const src = join(dirname(fileURLToPath(import.meta.url)), SKILL_NAME);

const argv = process.argv.slice(2);
const link = argv.includes('--link');
const custom = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--target' && argv[i + 1]) {
    custom.push(argv[i + 1]);
    i++;
  }
}
// 指定了 --target 时只装到指定目录，否则默认装到 WorkBuddy 用户级目录
const roots = custom.length ? custom : [join(homedir(), '.workbuddy', 'skills')];
if (argv.includes('--claude')) roots.push(join(homedir(), '.claude', 'skills'));

if (!existsSync(join(src, 'SKILL.md'))) {
  console.error(`source skill not found: ${join(src, 'SKILL.md')}`);
  process.exit(1);
}

for (const root of roots) {
  const dest = join(root, SKILL_NAME);
  mkdirSync(root, { recursive: true });
  // 只替换目标 skill 自身（目录或链接），不碰 skills 根下的其他 skill；
  // 目标是链接时只删链接本身，不触碰它指向的源目录
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink()) rmSync(dest, { force: true });
    else rmSync(dest, { recursive: true, force: true });
  }
  if (link) {
    symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
    console.log(`linked  ${dest} -> ${src}`);
  } else {
    cpSync(src, dest, { recursive: true });
    console.log(`copied  ${src} -> ${dest}`);
  }
}
