// @ts-check
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { packageRoot, dataDirectory, leanProjectDirectory } from '../src/runtime.ts';
import { prepareNativeProject, runCargo } from './native.mjs';

export const applicationPath = join(resolve(process.env.LEMMA_APPLICATIONS_DIR ?? join(homedir(), 'Applications')), 'Lemma.app');

/** @param {string} value */
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export async function installDesktop() {
  if (process.platform !== 'darwin') {
    console.log('Lemma CLI installed. The desktop app currently supports macOS.');
    return;
  }
  const { version } = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  let executable = process.env.LEMMA_DESKTOP_BINARY;
  if (executable === undefined) {
    console.log(`Building Lemma ${version} desktop app…`);
    const { nativeRoot } = await prepareNativeProject();
    const code = await runCargo(['build', '--locked', '--jobs', '2', '--target-dir', join(nativeRoot, 'target'), '--manifest-path', join(nativeRoot, 'Cargo.toml')]);
    if (code !== 0) throw new Error(`Desktop build failed (${code}). Install Rust and macOS developer tools, then repeat the installation.`);
    executable = join(nativeRoot, 'target', 'debug', 'lemma-desktop');
  }
  await access(executable, constants.X_OK);
  const applications = dirname(applicationPath);
  await mkdir(applications, { recursive: true });
  const staging = await mkdtemp(join(applications, '.lemma-install-'));
  const bundle = join(staging, 'Lemma.app');
  const contents = join(bundle, 'Contents');
  const resources = join(contents, 'Resources');
  const runtime = join(resources, 'app');
  let backedUp = false;
  let preserveBackup = false;
  const previous = join(staging, 'previous.app');
  try {
    await mkdir(join(contents, 'MacOS'), { recursive: true });
    await mkdir(runtime, { recursive: true });
    await copyFile(executable, join(contents, 'MacOS', 'Lemma'));
    await chmod(join(contents, 'MacOS', 'Lemma'), 0o755);
    await copyFile(join(packageRoot, 'package.json'), join(runtime, 'package.json'));
    await cp(join(packageRoot, 'dist'), join(runtime, 'dist'), { recursive: true });
    for (const file of ['lean-toolchain', 'lakefile.toml', 'lake-manifest.json', 'Lemma.lean', 'Checks/Environment.lean']) {
      const target = join(runtime, 'lean', file);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(packageRoot, 'lean', file), target);
    }
    await writeFile(join(resources, 'runtime.json'), JSON.stringify({
      workspaceRoot: 'app', nodePath: process.execPath,
      dataDirectory, leanProjectRoot: leanProjectDirectory(),
    }, null, 2) + '\n');
    const iconset = join(staging, 'Lemma.iconset');
    await mkdir(iconset);
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const file = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
        execFileSync('sips', ['-z', String(size * scale), String(size * scale), join(packageRoot, 'src-tauri', 'icons', 'icon.png'), '--out', join(iconset, file)], { stdio: 'pipe' });
      }
    }
    execFileSync('iconutil', ['--convert', 'icns', '--output', join(resources, 'Lemma.icns'), iconset], { stdio: 'pipe' });
    await writeFile(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Lemma</string>
<key>CFBundleIdentifier</key><string>company.billy.lemma</string>
<key>CFBundleName</key><string>Lemma</string>
<key>CFBundleDisplayName</key><string>Lemma</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${xml(version)}</string>
<key>CFBundleVersion</key><string>${xml(version)}</string>
<key>CFBundleIconFile</key><string>Lemma.icns</string>
<key>NSHighResolutionCapable</key><true/>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>\n`);
    await writeFile(join(contents, 'PkgInfo'), 'APPL????');
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'pipe' });
    let alreadyInstalled = false;
    try { await access(applicationPath); alreadyInstalled = true; }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
    if (alreadyInstalled) {
      const identifier = execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(applicationPath, 'Contents', 'Info.plist')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (identifier !== 'company.billy.lemma') throw new Error(`Another application already exists at ${applicationPath}. Select another LEMMA_APPLICATIONS_DIR.`);
      await rename(applicationPath, previous);
      backedUp = true;
    }
    try { await rename(bundle, applicationPath); }
    catch (error) {
      if (backedUp) {
        try { await rename(previous, applicationPath); }
        catch (restoreError) {
          preserveBackup = true;
          throw new Error(`Could not finish desktop installation. The previous app is preserved at ${previous}.`, { cause: new AggregateError([error, restoreError]) });
        }
      }
      throw error;
    }
    execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', applicationPath], { stdio: 'pipe' });
    console.log(`Installed Lemma ${version}: ${applicationPath}`);
  } finally {
    if (!preserveBackup) await rm(staging, { recursive: true, force: true });
  }
}
