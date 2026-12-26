// Builds the Windows installer and portable .exe from any computer: Windows, macOS or Linux, with no Wine.
//   node build/build-win.js            build into dist/
//   node build/build-win.js --publish  build and publish to GitHub Releases (needs GH_TOKEN)
//
// electron-builder normally runs the new installer under Wine on Linux to pull out its uninstaller. It also has
// a plain JavaScript reader that does the same job (it uses it on newer Macs); this script tells it to use that.
const path = require('path');

if (process.platform !== 'win32') {
  const mv = require('app-builder-lib/out/util/macosVersion');
  mv.isMacOsCatalina = () => true;
}

const builder = require('electron-builder');

// show the launcher as "WildHavenGames Launcher" in Windows (Task Manager, Discord's list of programs), apart from
// the games it runs, without renaming the .exe or its data folder (which would lose players' settings and saves)
const { WinPackager } = require('app-builder-lib/out/winPackager');
const { stampName } = require('./after-pack');
const sign = WinPackager.prototype.signAndEditResources;
WinPackager.prototype.signAndEditResources = async function (file, ...rest) {
  const r = await sign.call(this, file, ...rest);
  if (/\.exe$/i.test(file) && !/uninstall|setup/i.test(path.basename(file))) await stampName(file).catch(e => console.warn('  • could not name the .exe:', e.message));
  return r;
};

const publish = process.argv.includes('--publish') ? 'always' : 'never';

builder.build({
  projectDir: path.join(__dirname, '..'),
  targets: builder.Platform.WINDOWS.createTarget(['nsis', 'portable'], builder.Arch.x64),
  publish,
}).then(files => {
  console.log('\nBuilt:\n' + files.filter(f => f.endsWith('.exe')).map(f => '  ' + path.relative(process.cwd(), f)).join('\n'));
}).catch(err => { console.error(err); process.exit(1); });
