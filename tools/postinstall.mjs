// @ts-check
// Local dependency installs precede prepare; global installs and links install both products.
const globalInstall = process.env.npm_config_global === 'true' || process.env.npm_command === 'link';
if (globalInstall && process.env.LEMMA_SKIP_DESKTOP_INSTALL !== '1') {
  try {
    const { installDesktop } = await import(new URL('../dist/tools/install-desktop.mjs', import.meta.url).href);
    await installDesktop();
  } catch (error) {
    console.error(`Lemma desktop installation failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
