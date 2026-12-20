"""Build the portable Windows x64 ZIP: Electron (the version npm ci installed), StreamSnap's own exe icon and name, and FFmpeg.

    python packaging/windows.py [electron.zip] [--ffmpeg ffmpeg.zip | --no-ffmpeg] [--ffmpeg-branch 9.1] [--plain-exe]

Electron's archive is downloaded (or taken from the path given) and checked against the checksums the installed electron package
lists. StreamSnap.exe gets StreamSnap's icon and version details (Task Manager and Explorer say StreamSnap, not Electron): that
needs Node and the resedit package (npm install --no-save --package-lock=false resedit); --plain-exe skips it.

FFmpeg (ffmpeg.exe, ffprobe.exe and their DLLs) goes in resources\\ffmpeg, where the app looks for it first (src/lib/winenv.js): Live
TV, DVR and format conversion work without installing anything. It is BtbN's GPL build (github.com/BtbN/FFmpeg-Builds, with the
NVIDIA encoder), the release branch Linux has (FFmpeg 9 since Fedora 45: 9.1) unless --ffmpeg-branch says otherwise, the shared variant (the two
programs share their DLLs: about 200 MB instead of 335), checked against the release's own checksums. Its licence goes with it.
The ZIP is unsigned."""
import sys as _sys
_sys.dont_write_bytecode = True
import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen, urlretrieve
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'packaging'))
import make_ico  # noqa: E402

FFMPEG_RELEASE = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/'


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def pick_ffmpeg(checksums, branch):
    """The asset to use: the shared GPL build of `branch`, else the newest release branch's."""
    names = {name: digest for digest, name in (line.split() for line in checksums.splitlines() if line.strip())}
    want = f'ffmpeg-n{branch}-latest-win64-gpl-shared-{branch}.zip'
    if want in names:
        return want, names[want]
    found = sorted((tuple(int(x) for x in m.group(1).split('.')), n) for n in names
                   if (m := re.fullmatch(r'ffmpeg-n([\d.]+)-latest-win64-gpl-shared-[\d.]+\.zip', n)))
    if not found:
        raise SystemExit('No Windows FFmpeg build found in the release')
    name = found[-1][1]
    print(f'FFmpeg {branch} is no longer offered; using {name}')
    return name, names[name]


def ffmpeg_zip(temp, given, branch):
    checksums = urlopen(FFMPEG_RELEASE + 'checksums.sha256', timeout=60).read().decode()
    if given:
        source = Path(given)
        name = source.name
        digest = next((d for d, n in (l.split() for l in checksums.splitlines() if l.strip()) if n == name), None)
    else:
        name, digest = pick_ffmpeg(checksums, branch)
        source = Path(temp) / name
        print('Downloading', name)
        urlretrieve(FFMPEG_RELEASE + name, source)
    if not digest or sha256(source) != digest:
        raise SystemExit(f'FFmpeg checksum mismatch for {name}')
    return source, name, digest


def branded_exe(temp, runtime, version):
    """electron.exe with StreamSnap's icon and version details (packaging/winexe.cjs)."""
    src, out, ico = Path(temp) / 'electron.exe', Path(temp) / 'StreamSnap.exe', Path(temp) / 'streamsnap.ico'
    src.write_bytes(runtime.read('electron.exe'))
    ico.write_bytes(make_ico.build())
    node = shutil.which('node')
    if not node:
        raise SystemExit('Node is needed to give StreamSnap.exe its icon (or pass --plain-exe)')
    r = subprocess.run([node, str(root / 'packaging/winexe.cjs'), str(src), str(out), str(ico), version])
    if r.returncode:
        raise SystemExit('Could not give StreamSnap.exe its icon: npm install --no-save --package-lock=false resedit (or pass --plain-exe)')
    return out.read_bytes()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('electron', nargs='?', help="Electron's win32-x64 zip (downloaded when not given)")
    ap.add_argument('--ffmpeg', help='a BtbN win64 FFmpeg zip to use instead of downloading one')
    ap.add_argument('--no-ffmpeg', action='store_true', help='leave FFmpeg out (the app then needs one installed)')
    ap.add_argument('--ffmpeg-branch', default='9.1')
    ap.add_argument('--plain-exe', action='store_true', help="keep Electron's icon and name on the exe")
    a = ap.parse_args()

    electron = root / 'node_modules/electron'
    version = json.loads((electron / 'package.json').read_text())['version']
    app_version = json.loads((root / 'package.json').read_text())['version']
    archive = f'electron-v{version}-win32-x64.zip'
    expected = json.loads((electron / 'checksums.json').read_text())[archive]
    target = root / 'dist/StreamSnap-Windows-x64.zip'
    target.parent.mkdir(exist_ok=True)
    with TemporaryDirectory() as temp:
        if a.electron:
            source = Path(a.electron)
        else:
            source = Path(temp) / archive
            urlretrieve(f'https://github.com/electron/electron/releases/download/v{version}/{archive}', source)
        if sha256(source) != expected:
            raise SystemExit('Electron checksum mismatch')
        ff = None if a.no_ffmpeg else ffmpeg_zip(temp, a.ffmpeg, a.ffmpeg_branch)
        with ZipFile(source) as runtime, ZipFile(target, 'w', ZIP_DEFLATED, compresslevel=5) as out:
            exe = None if a.plain_exe else branded_exe(temp, runtime, app_version)
            for item in runtime.namelist():
                if item == 'electron.exe':
                    out.writestr('StreamSnap/StreamSnap.exe', exe if exe else runtime.read(item))
                else:
                    out.writestr('StreamSnap/' + item, runtime.read(item))
            for folder in ['src', 'public', 'desktop', 'bin']:
                for file in (root / folder).rglob('*'):
                    if file.is_file() and '__pycache__' not in file.parts:
                        out.write(file, 'StreamSnap/resources/app/' + file.relative_to(root).as_posix())
            out.write(root / 'package.json', 'StreamSnap/resources/app/package.json')
            out.write(root / 'README.md', 'StreamSnap/README.md')
            if ff:
                path, name, digest = ff
                with ZipFile(path) as fz:
                    for item in fz.namelist():
                        parts = item.split('/')
                        if len(parts) == 3 and parts[1] == 'bin' and (parts[2].endswith('.dll') or parts[2] in ('ffmpeg.exe', 'ffprobe.exe')):
                            out.writestr('StreamSnap/resources/ffmpeg/' + parts[2], fz.read(item))
                        elif len(parts) == 2 and parts[1] == 'LICENSE.txt':
                            out.writestr('StreamSnap/resources/ffmpeg/LICENSE.txt', fz.read(item))
                out.writestr('StreamSnap/resources/ffmpeg/SOURCE.txt',
                             f'FFmpeg, from {FFMPEG_RELEASE}{name}\nsha256 {digest}\nBuilt by BtbN (github.com/BtbN/FFmpeg-Builds); licensed under the GPL (LICENSE.txt).\n'
                             'Its source code: https://github.com/FFmpeg/FFmpeg and the build scripts at https://github.com/BtbN/FFmpeg-Builds\n')
    print(target)


if __name__ == '__main__':
    main()
