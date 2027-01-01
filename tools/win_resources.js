// afterPack-Schritt fuer electron-builder: Symbol und Versionsangaben in die
// Windows-exe schreiben, ohne rcedit/wine. Wird von build_tool_electron.py nur
// benutzt, wenn die Windows-Ausgabe unter Linux gebaut wird.
const fs = require('fs');
const path = require('path');

module.exports = async function (context) {
  const base = context.packager.projectDir;
  // resedit bringt electron-builder mit (app-builder-lib).
  const ResEdit = require(require.resolve('resedit', { paths: [path.join(base, 'node_modules', 'app-builder-lib'), base] }));
  const info = context.packager.appInfo;
  const file = path.join(context.appOutDir, info.productFilename + '.exe');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(file));
  const res = ResEdit.NtExecutableResource.from(exe);

  const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(base, 'icon', 'icon.ico')));
  const group = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)[0];
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries, group ? group.id : 1, group ? group.lang : 1033, ico.icons.map(function (i) { return i.data; }));

  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  const v = info.version.split('.').map(Number);
  vi.setFileVersion(v[0], v[1], v[2], 0);
  vi.setProductVersion(v[0], v[1], v[2], 0);
  vi.getAllLanguagesForStringValues().forEach(function (lang) {
    vi.setStringValues(lang, {
      FileDescription: info.productName, ProductName: info.productName,
      InternalName: info.productName, OriginalFilename: info.productFilename + '.exe',
      CompanyName: info.companyName || '', LegalCopyright: info.copyright,
    });
  });
  vi.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  fs.writeFileSync(file, Buffer.from(exe.generate()));
};
