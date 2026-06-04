// Package a platform-specific .vsix for the host platform (or a target passed
// as the first CLI arg). VS Code uses target triples like `linux-x64`,
// `darwin-arm64`, `win32-x64`; this maps Node's process.platform/arch to those
// and shells out to vsce.
//
// Usage:
//   node scripts/package-target.mjs            # host platform
//   node scripts/package-target.mjs linux-arm64
import { execFileSync } from 'node:child_process';

const PLATFORM_MAP = { win32: 'win32', darwin: 'darwin', linux: 'linux' };
const ARCH_MAP = { x64: 'x64', arm64: 'arm64', arm: 'armhf', ia32: 'ia32' };

function hostTarget() {
  const platform = PLATFORM_MAP[process.platform];
  const arch = ARCH_MAP[process.arch];
  if (!platform || !arch) {
    throw new Error(`Unsupported host platform: ${process.platform}/${process.arch}`);
  }
  return `${platform}-${arch}`;
}

const target = process.argv[2] || hostTarget();
console.log(`Packaging .vsix for target: ${target}`);

// vsce lives in node_modules/.bin; resolve via npx for portability.
execFileSync('npx', ['vsce', 'package', '--target', target], { stdio: 'inherit' });
