import { copyFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const native = dirname(dirname(fileURLToPath(import.meta.url)));
const root = dirname(native);
const bundle = join(root, '.native', 'Lemma.app');
const contents = join(bundle, 'Contents');
const resources = join(contents, 'Resources');
await mkdir(join(contents, 'MacOS'), { recursive: true });
await mkdir(resources, { recursive: true });
// Replace the executable atomically so a running Lemma keeps its original file.
const executable = join(contents, 'MacOS', 'Lemma');
const stagedExecutable = `${executable}.next`;
await copyFile(join(native, 'target', 'debug', 'lemma-desktop'), stagedExecutable);
await rename(stagedExecutable, executable);
const iconset = join(root, '.native', 'Lemma.iconset');
await mkdir(iconset, { recursive: true });
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const filename = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
    const result = spawnSync('sips', ['-z', String(size * scale), String(size * scale), join(native, 'icons', 'icon.png'), '--out', join(iconset, filename)], { stdio: 'ignore' });
    if (result.status !== 0) throw new Error('Could not prepare the local app icon.');
  }
}
const iconResult = spawnSync('iconutil', ['--convert', 'icns', '--output', join(resources, 'Lemma.icns'), iconset], { stdio: 'inherit' });
if (iconResult.status !== 0) throw new Error('Could not create the local app icon.');
await writeFile(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Lemma</string>
<key>CFBundleIdentifier</key><string>company.billy.lemma</string>
<key>CFBundleName</key><string>Lemma</string>
<key>CFBundleDisplayName</key><string>Lemma</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleIconFile</key><string>Lemma.icns</string>
<key>NSHighResolutionCapable</key><true/>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
`);
await writeFile(join(contents, 'PkgInfo'), 'APPL????');
console.log(bundle);
