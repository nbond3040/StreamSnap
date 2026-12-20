'use strict';
/* StreamSnap.exe's own icon and name: Electron's electron.exe, with StreamSnap's icon in place of Electron's and its version details
   (what Task Manager, Explorer's Details tab and the Start menu show) saying StreamSnap. Used by packaging/windows.py.

     node packaging/winexe.cjs <electron.exe> <out.exe> <icon.ico> <version>

   Needs the resedit package (pure JavaScript, works on any system): npm install --no-save --package-lock=false resedit
   Electron's code signature doesn't survive the change, so the exe is unsigned (the ZIP always was). */
const fs = require('fs');

const [, , input, output, icoFile, version = '0.0.0'] = process.argv;
let ResEdit;
try { ResEdit = require('resedit'); } catch {
  console.error('winexe: the resedit package is missing (npm install --no-save --package-lock=false resedit)');
  process.exit(2);
}
const exe = ResEdit.NtExecutable.from(fs.readFileSync(input), { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(exe);

// the icon: Electron's main icon group (the first one) replaced with every size of StreamSnap's
const ico = ResEdit.Data.IconFile.from(fs.readFileSync(icoFile));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const target = groups[0] || { id: 1, lang: 1033 };
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, target.id, target.lang, ico.icons.map((i) => i.data));

// the version details
const parts = String(version).split(/[.-]/).map((n) => Number(n) || 0).concat([0, 0, 0, 0]).slice(0, 4);
const infos = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
const vi = infos[0] || ResEdit.Resource.VersionInfo.createEmpty();
const lang = { lang: 1033, codepage: 1200 };
vi.setFileVersion(...parts, lang.lang);
vi.setProductVersion(...parts, lang.lang);
vi.setStringValues(lang, {
  FileDescription: 'StreamSnap', ProductName: 'StreamSnap', InternalName: 'StreamSnap', OriginalFilename: 'StreamSnap.exe',
  CompanyName: 'StreamSnap', LegalCopyright: 'MIT licence; Electron and Chromium under their own licences', FileVersion: version, ProductVersion: version,
});
vi.outputToResourceEntries(res.entries);

res.outputResource(exe);
fs.writeFileSync(output, Buffer.from(exe.generate()));
console.log(`winexe: ${output} (icon and version ${version})`);
