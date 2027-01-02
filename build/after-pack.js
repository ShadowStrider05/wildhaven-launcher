// electron-builder hook. On Windows, electron-builder stamps the launcher's icon and name into the .exe itself.
// When building the Windows version on Linux or macOS without a working Wine, it can't, so do it here in plain
// JavaScript (resedit) instead.
const fs = require('fs');
const path = require('path');
// the name Windows shows for the launcher (Task Manager, Discord's game list); the .exe keeps its file name
const DISPLAY = require('../package.json').displayName || 'WildHavenGames™ Launcher';

exports.default = async function afterPack(ctx) {
  if (ctx.electronPlatformName !== 'win32' || process.platform === 'win32') return;
  const ResEdit = await import('resedit');
  const { productFilename, info } = ctx.packager.appInfo ? { productFilename: ctx.packager.appInfo.productFilename, info: ctx.packager.appInfo } : {};
  const exePath = path.join(ctx.appOutDir, productFilename + '.exe');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(__dirname, 'icon.ico')));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const target = groups[0];
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, target ? target.id : 1, target ? target.lang : 1033, ico.icons.map(i => i.data));

  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  const [a, b, c] = String(info.version).split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const lang = vi.getAllLanguagesForStringValues()[0] || { lang: 1033, codepage: 1200 };
  vi.setFileVersion(a, b, c, 0, lang.lang);
  vi.setProductVersion(a, b, c, 0, lang.lang);
  vi.setStringValues(lang, {
    ProductName: DISPLAY, FileDescription: DISPLAY, CompanyName: info.companyName || 'WildHavenGames Studio™',
    LegalCopyright: info.copyright, OriginalFilename: productFilename + '.exe', InternalName: productFilename,
    FileVersion: info.version, ProductVersion: info.version,
  });
  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  console.log('  • stamped icon and version info into', path.basename(exePath));
};

// on Windows, electron-builder stamps the version info itself after this hook (rcedit), with the product name;
// build-win.js calls this afterwards to put the launcher's display name back
exports.stampName = async function stampName(exePath) {
  const ResEdit = await import('resedit');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  if (!vi) return;
  const lang = vi.getAllLanguagesForStringValues()[0] || { lang: 1033, codepage: 1200 };
  vi.setStringValues(lang, { FileDescription: DISPLAY, ProductName: DISPLAY });
  vi.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  console.log('  • named', path.basename(exePath), DISPLAY);
};
