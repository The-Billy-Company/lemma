// @ts-check
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const output = join(root, '.native', 'releases');

/** @param {string} command @param {string[]} args */
function run(command, args) {
  return execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// JSON string literals also quote paths safely inside AppleScript source.
/** @param {string} value */
const quoted = value => JSON.stringify(value);

/** @param {string} binary */
function minimumSystemVersion(binary) {
  const version = run('xcrun', ['vtool', '-show-build', binary]).match(/\bminos\s+(\d+(?:\.\d+)+)/)?.[1];
  if (version === undefined) throw new Error(`Cannot determine the minimum macOS version for ${binary}.`);
  return version;
}

if (process.platform !== 'darwin') throw new Error('DMG packaging requires macOS.');
const nodeRoot = resolve(process.env.LEMMA_DMG_NODE_ROOT ?? dirname(dirname(process.execPath)));
const node = join(nodeRoot, 'bin', 'node');
await access(node, constants.X_OK);
await access(join(nodeRoot, 'LICENSE'));
const nodeInfo = JSON.parse(run(node, ['-p', 'JSON.stringify({arch:process.arch,major:Number(process.versions.node.split(".")[0])})']));
if (nodeInfo.arch !== process.arch || nodeInfo.major < 24) throw new Error('Use a standalone Node 24+ distribution matching this machine’s architecture.');
const dependencies = run('otool', ['-L', node]).split('\n').slice(1).map(line => line.trim());
if (dependencies.some(line => !line.startsWith('/System/') && !line.startsWith('/usr/lib/'))) {
  throw new Error('Node depends on external libraries. Set LEMMA_DMG_NODE_ROOT to an official standalone Node distribution with bin/node and LICENSE.');
}

await mkdir(output, { recursive: true });
const staging = await mkdtemp(join(root, '.native', 'dmg-build-'));
const imageRoot = join(staging, 'image');
const mount = join(staging, 'mounted');
const writableImage = join(staging, 'installer.dmg');
const packedImage = join(staging, 'release.dmg');
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const destination = join(output, `Lemma-${version}-macOS-${process.arch}.dmg`);
let attached = false;
try {
  console.log('Building the compiled runtime and release desktop shell…');
  execFileSync(process.execPath, [join(root, 'tools', 'build.mjs')], { cwd: root, stdio: 'inherit' });
  const { prepareNativeProject, runCargo } = await import('./native.mjs');
  const { nativeRoot } = await prepareNativeProject();
  const code = await runCargo(['build', '--release', '--locked', '--jobs', '2', '--manifest-path', join(nativeRoot, 'Cargo.toml')]);
  if (code !== 0) throw new Error(`Release desktop build failed (${code}).`);
  process.env.LEMMA_APPLICATIONS_DIR = imageRoot;
  process.env.LEMMA_DESKTOP_BINARY = join(nativeRoot, 'target', 'release', 'lemma-desktop');
  const { installDesktop } = await import('./install-desktop.mjs');
  await installDesktop();

  const app = join(imageRoot, 'Lemma.app');
  const resources = join(app, 'Contents', 'Resources');
  const minimumOS = ['13.0', minimumSystemVersion(node), minimumSystemVersion(join(app, 'Contents', 'MacOS', 'Lemma'))]
    .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))[0];
  if (minimumOS === undefined) throw new Error('Cannot determine the app’s minimum macOS version.');
  run('plutil', ['-replace', 'LSMinimumSystemVersion', '-string', minimumOS, join(app, 'Contents', 'Info.plist')]);
  // Keep the existing npm installer’s system-Node behavior; only the DMG embeds Node.
  await copyFile(node, join(resources, 'node'));
  await chmod(join(resources, 'node'), 0o755);
  await copyFile(join(nodeRoot, 'LICENSE'), join(resources, 'Node-LICENSE.txt'));
  await writeFile(join(resources, 'runtime.json'), JSON.stringify({ workspaceRoot: 'app', nodePath: 'node' }, null, 2) + '\n');
  run('codesign', ['--force', '--sign', '-', join(resources, 'node')]);
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  await symlink('/Applications', join(imageRoot, 'Applications'));
  await mkdir(join(imageRoot, '.background'));
  // Preserve all artwork pixels, declaring its intended 768×512 point Retina size.
  run('sips', ['-s', 'dpiWidth', '144', '-s', 'dpiHeight', '144', join(root, 'src-tauri', 'dmg', 'background.png'), '--out', join(imageRoot, '.background', 'background.png')]);
  console.log('Creating the custom drag-to-Applications installer…');
  run('hdiutil', ['create', '-quiet', '-volname', 'Lemma', '-srcfolder', imageRoot, '-fs', 'HFS+', '-format', 'UDRW', writableImage]);
  await mkdir(mount);
  run('hdiutil', ['attach', '-quiet', '-readwrite', '-noautoopen', '-nobrowse', '-mountpoint', mount, writableImage]);
  attached = true;
  run('osascript', ['-e', `
tell application "Finder"
  set installerFolder to POSIX file ${quoted(mount)} as alias
  open installerFolder
  set installerWindow to container window of installerFolder
  set current view of installerWindow to icon view
  set toolbar visible of installerWindow to false
  set statusbar visible of installerWindow to false
  set bounds of installerWindow to {160, 120, 928, 660}
  set viewOptions to icon view options of installerWindow
  set arrangement of viewOptions to not arranged
  set icon size of viewOptions to 104
  set text size of viewOptions to 13
  set background picture of viewOptions to file ".background:background.png" of installerFolder
  set position of item "Lemma.app" of installerFolder to {222, 289}
  set position of item "Applications" of installerFolder to {545, 289}
  update installerFolder without registering applications
  delay 2
  close installerWindow
end tell`]);
  await access(join(mount, '.DS_Store'));
  run('sync', []);
  run('hdiutil', ['detach', '-quiet', mount]);
  attached = false;
  run('hdiutil', ['convert', '-quiet', writableImage, '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-o', packedImage]);
  run('hdiutil', ['verify', packedImage]);
  // Publish only a complete, verified image; keep any previous build until this point.
  await rename(packedImage, destination);
  console.log(`Created ${destination}`);
  console.log(`Requires macOS ${minimumOS} or newer; ad-hoc signed, not notarized.`);
} finally {
  if (attached) run('hdiutil', ['detach', '-quiet', mount]);
  await rm(staging, { recursive: true, force: true });
}
