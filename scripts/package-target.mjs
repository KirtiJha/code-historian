// Package a platform-specific .vsix for the host platform (or a target passed
// as the first CLI arg). VS Code uses target triples like `linux-x64`,
// `darwin-arm64`, `win32-x64`; this maps Node's process.platform/arch to those
// and shells out to vsce.
//
// It also trims `onnxruntime-node` (the built-in neural embedding runtime),
// which ships every platform's native binary in a single ~93 MB package, down
// to just the target platform's binary. (`@lancedb/lancedb` doesn't need this:
// it uses per-platform npm packages, so only the host's is ever installed.)
//
// Usage:
//   node scripts/package-target.mjs            # host platform
//   node scripts/package-target.mjs linux-arm64
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const PLATFORM_MAP = { win32: 'win32', darwin: 'darwin', linux: 'linux' };
const ARCH_MAP = { x64: 'x64', arm64: 'arm64', arm: 'armhf', ia32: 'ia32' };

const ONNX_PLATFORMS = ['darwin', 'linux', 'win32'];
const ONNX_ARCHES = ['x64', 'arm64'];
const ONNX_BIN = 'node_modules/onnxruntime-node/bin/napi-v3';
const IGNORE_FILE = '.vscodeignore';
const MARK_START = '# >>> package-target: onnx trim';
const MARK_END = '# <<< package-target: onnx trim';

function hostTarget() {
  const platform = PLATFORM_MAP[process.platform];
  const arch = ARCH_MAP[process.arch];
  if (!platform || !arch) {
    throw new Error(`Unsupported host platform: ${process.platform}/${process.arch}`);
  }
  return `${platform}-${arch}`;
}

/** Append .vscodeignore rules excluding every ONNX binary except the target's. */
function addOnnxTrim(target) {
  if (!existsSync(ONNX_BIN)) {
    return false; // onnxruntime-node not installed (e.g. neural deps absent)
  }
  const [os, arch] = target.split('-');
  const lines = [MARK_START];
  for (const o of ONNX_PLATFORMS) {
    for (const a of ONNX_ARCHES) {
      if (o === os && a === arch) continue;
      lines.push(`${ONNX_BIN}/${o}/${a}/**`);
    }
  }
  lines.push(MARK_END, '');
  const current = existsSync(IGNORE_FILE) ? readFileSync(IGNORE_FILE, 'utf8') : '';
  writeFileSync(IGNORE_FILE, `${current.trimEnd()}\n${lines.join('\n')}`);
  return true;
}

/** Remove the trim block so the working tree is left clean. */
function removeOnnxTrim() {
  if (!existsSync(IGNORE_FILE)) return;
  const content = readFileSync(IGNORE_FILE, 'utf8');
  const cleaned = content.replace(
    new RegExp(`\\n?${MARK_START}[\\s\\S]*?${MARK_END}\\n?`, 'g'),
    '\n'
  );
  writeFileSync(IGNORE_FILE, cleaned.replace(/\n{3,}/g, '\n\n'));
}

const target = process.argv[2] || hostTarget();
console.log(`Packaging .vsix for target: ${target}`);

const trimmed = addOnnxTrim(target);
if (trimmed) console.log(`Trimmed onnxruntime-node to ${target} only`);
try {
  // vsce lives in node_modules/.bin; resolve via npx for portability.
  execFileSync('npx', ['vsce', 'package', '--target', target], { stdio: 'inherit' });
} finally {
  if (trimmed) removeOnnxTrim();
}
