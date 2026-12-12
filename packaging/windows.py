"""Build a portable Windows x64 ZIP using the Electron version installed by npm ci."""
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from urllib.request import urlretrieve
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
electron = root / 'node_modules/electron'
version = json.loads((electron / 'package.json').read_text())['version']
archive = f'electron-v{version}-win32-x64.zip'
expected = json.loads((electron / 'checksums.json').read_text())[archive]
target = root / 'dist/StreamSnap-Windows-x64.zip'
target.parent.mkdir(exist_ok=True)
with TemporaryDirectory() as temp:
    if len(sys.argv) > 1:
        source = Path(sys.argv[1])
    else:
        source = Path(temp) / archive
        urlretrieve(f'https://github.com/electron/electron/releases/download/v{version}/{archive}', source)
    if hashlib.sha256(source.read_bytes()).hexdigest() != expected:
        raise SystemExit('Electron checksum mismatch')
    with ZipFile(source) as runtime, ZipFile(target, 'w', ZIP_DEFLATED, compresslevel=5) as out:
        for item in runtime.namelist():
            name = 'StreamSnap.exe' if item == 'electron.exe' else item
            out.writestr('StreamSnap/' + name, runtime.read(item))
        for folder in ['src', 'public', 'desktop', 'bin']:
            for file in (root / folder).rglob('*'):
                if file.is_file() and '__pycache__' not in file.parts:
                    out.write(file, 'StreamSnap/resources/app/' + file.relative_to(root).as_posix())
        out.write(root / 'package.json', 'StreamSnap/resources/app/package.json')
        out.write(root / 'README.md', 'StreamSnap/README.md')
print(target)
