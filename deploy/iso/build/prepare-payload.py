#!/usr/bin/env python3
"""Stage a clean source appliance, never a copy of a production database."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import tarfile
from repository import verify_repository

ROOTS = ('src', 'public', 'scripts', 'tests', 'deploy', 'package.json', 'README.md',
         'DEPLOYMENT.md', 'DESIGN.md', 'PRODUCT.md', 'CONTRACT.md', 'SERVICE_IMPORT.md',
         '.env.example', '.gitignore')
NODE_SHA256 = 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17'

def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(4 * 1024 * 1024), b''):
            value.update(block)
    return value.hexdigest()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', type=Path, required=True)
    parser.add_argument('--payload', type=Path, required=True)
    parser.add_argument('--node', type=Path, required=True)
    parser.add_argument('--node-sha256', default=NODE_SHA256)
    parser.add_argument('--version', default='1.0.1')
    args = parser.parse_args()
    project, payload = args.project.resolve(), args.payload.resolve()
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', args.version):
        raise ValueError('A stable numeric version is required')
    if project == payload or project in payload.parents:
        raise ValueError('Payload must be outside the source tree')
    if digest(args.node) != args.node_sha256:
        raise ValueError('Official Node archive SHA256 differs')
    repository = verify_repository(payload / 'debs')
    payload.mkdir(parents=True, exist_ok=True)
    sources = []
    for root in ROOTS:
        path = project / root
        if not path.exists():
            raise ValueError('Source entry is missing: ' + root)
        sources.extend([path] if path.is_file() else path.rglob('*'))
    manifest = []
    archive = payload / 'app.tar.gz'
    with archive.open('wb') as target:
        with gzip.GzipFile(filename='', mode='wb', fileobj=target, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode='w', format=tarfile.USTAR_FORMAT) as tar:
                for path in sorted(sources):
                    relative = path.relative_to(project)
                    if '__pycache__' in relative.parts or path.suffix in ('.pyc', '.pyo') or path.name.endswith(('~', '.swp', '.tmp')):
                        continue
                    if path.is_symlink():
                        raise ValueError('Source symlinks are not supported: ' + str(relative))
                    if not path.is_file():
                        continue
                    if any(part in ('.git', 'node_modules', 'data', 'work') for part in relative.parts):
                        raise ValueError('Unexpected runtime/build directory: ' + str(relative))
                    if re.search(r'\.(sqlite(?:-wal|-shm)?|db|key|pem)$', path.name) or (path.name.startswith('.env') and path.name != '.env.example'):
                        raise ValueError('Runtime state or credentials in source: ' + str(relative))
                    data = path.read_bytes()
                    if relative.as_posix() == 'package.json':
                        package = json.loads(data)
                        package['version'] = args.version
                        data = (json.dumps(package, indent=2) + '\n').encode()
                    member = tarfile.TarInfo('accel-radius/' + relative.as_posix())
                    member.size, member.mode, member.uid, member.gid, member.mtime = len(data), 0o644, 0, 0, 0
                    tar.addfile(member, io.BytesIO(data))
                    manifest.append({'path': relative.as_posix(), 'sha256': hashlib.sha256(data).hexdigest()})
    for name in ('install-offline.sh', 'appliance-setup.mjs', 'nexus-appliance-setup.service'):
        shutil.copyfile(project / 'deploy/iso' / name, payload / name)
    if args.node.resolve() != (payload / 'node.tar.xz').resolve():
        shutil.copyfile(args.node, payload / 'node.tar.xz')
    (payload / 'appliance.conf').write_text('APPLIANCE_TIMEZONE=Asia/Beirut\n', encoding='utf-8')
    (payload / 'source-manifest.json').write_text(json.dumps({'version': args.version, 'files': manifest, 'app_sha256': digest(archive), 'node_sha256': args.node_sha256, 'offline_repository': repository, 'state': 'fresh installation; no subscriber/NAS/billing data'}, indent=2) + '\n', encoding='utf-8')
    print(f'Staged appliance v{args.version}: {len(manifest)} source files; Node SHA256 verified; no production data')

if __name__ == '__main__':
    main()
