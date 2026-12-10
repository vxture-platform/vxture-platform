#!/usr/bin/env python3
"""Move the existing Office engine without changing its API or authorization.

@package @vxture/repo
@layer Infrastructure
@category deployment
@author AI-Generated
@date 2026-12-10
"""
import argparse
import copy
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import time

SOURCE = Path('/srv/md0/bidproposal/onlyoffice-validation')
TARGET = Path('/srv/md0/office')
OLD = 'jadera-office-validation'
NEW = 'office-documentserver'
NETWORK = 'office-net'
IMAGE = 'onlyoffice/documentserver@sha256:ca17889f10b11141cc6441836aebdd2835cf3e1b49681b2fd6e155c94b7850b3'
BINDS = {'data': '/var/www/onlyoffice/Data', 'lib': '/var/lib/onlyoffice', 'logs': '/var/log/onlyoffice'}
CONFIG = 'office-autoassembly.local-production-linux.json'
CONFIG_TARGET = '/etc/onlyoffice/documentserver/local-production-linux.json'
FONT_TARGET = '/usr/share/fonts/truetype/custom'


class MigrationError(Exception):
    """Expose only a fixed operation code, never subprocess output or secrets."""


def require(value, code):
    if not value:
        raise MigrationError(code)


def run(args, timeout=60):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    require(result.returncode == 0, 'HOST_OPERATION_FAILED')
    return result.stdout


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def write_private(path, value):
    data = json.dumps(value, sort_keys=True, indent=2) + '\n'
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as output:
        output.write(data)


def inspect(name):
    return json.loads(run(['docker', 'inspect', name]))[0]


def names():
    return run(['docker', 'ps', '-a', '--format', '{{.Names}}']).splitlines()


def validate(source, target_exists=False):
    require(source['Name'] == '/' + OLD and source['State']['Running'], 'SOURCE_NOT_RUNNING')
    require(source['Config']['Image'] == IMAGE, 'IMAGE_DRIFT')
    require(not target_exists, 'TARGET_CONTAINER_EXISTS')
    host = source['HostConfig']
    require(not host['Privileged'] and not host.get('Devices') and not host.get('Links'), 'UNREVIEWED_HOST_OPTIONS')
    require(host['RestartPolicy']['Name'] == 'unless-stopped', 'RESTART_POLICY_DRIFT')
    require(set(host['PortBindings']) == {'80/tcp'}, 'PORT_DRIFT')
    bindings = host['PortBindings']['80/tcp']
    require(isinstance(bindings, list) and len(bindings) == 1, 'PORT_DRIFT')
    try:
        ipaddress.ip_address(bindings[0]['HostIp'])
        require(str(int(bindings[0]['HostPort'])) == bindings[0]['HostPort'] and 1 <= int(bindings[0]['HostPort']) <= 65535, 'PORT_DRIFT')
    except (ValueError, KeyError):
        raise MigrationError('PORT_DRIFT') from None
    require(set(source['NetworkSettings']['Networks']) == {'jadera-office-validation'}, 'NETWORK_DRIFT')
    mounts = {m['Destination']: m for m in source['Mounts']}
    require(set(mounts) == set(BINDS.values()) | {CONFIG_TARGET, FONT_TARGET}, 'MOUNT_DRIFT')
    for name, destination in BINDS.items():
        item = mounts[destination]
        require(item['Type'] == 'bind' and item['Source'] == str(SOURCE / name) and item['RW'], 'BIND_DRIFT')
    config = mounts[CONFIG_TARGET]
    require(config['Type'] == 'bind' and config['Source'] == str(SOURCE / CONFIG) and not config['RW'], 'CONFIG_DRIFT')
    fonts = mounts[FONT_TARGET]
    require(fonts['Type'] == 'volume' and fonts.get('Name'), 'FONT_VOLUME_DRIFT')
    require(all('\n' not in value and '\r' not in value for value in source['Config']['Env']), 'MULTILINE_ENVIRONMENT')
    return fonts


def source_fingerprint(value):
    # Hash secret values in memory; the public plan contains only the fingerprint.
    result = copy.deepcopy({k: value[k] for k in ['Id', 'Image', 'Config', 'HostConfig', 'Mounts']})
    # Docker can enumerate mount maps in a different order on each inspection.
    result['Mounts'].sort(key=lambda item: item['Destination'])
    result['Config']['Env'].sort()
    result['sourceFiles'] = {name: hashlib.sha256((SOURCE / name).read_bytes()).hexdigest()
                             for name in ['compose.yml', 'compose.override.yml', 'office.env', CONFIG]}
    return digest(result)


def compose(source, fonts):
    host = source['HostConfig']
    volumes = [{'type': 'bind', 'source': str(TARGET / name), 'target': destination}
               for name, destination in BINDS.items()]
    volumes += [{'type': 'bind', 'source': str(TARGET / 'etc' / CONFIG), 'target': CONFIG_TARGET, 'read_only': True},
                {'type': 'volume', 'source': 'office-fonts', 'target': FONT_TARGET}]
    service = {'image': IMAGE, 'container_name': NEW, 'hostname': source['Config']['Hostname'],
               'restart': 'unless-stopped', 'env_file': [{'path': str(TARGET / 'etc' / 'engine.env'), 'format': 'raw'}],
               'ports': [{'target': 80, 'published': host['PortBindings']['80/tcp'][0]['HostPort'],
                          'host_ip': host['PortBindings']['80/tcp'][0]['HostIp'], 'protocol': 'tcp'}],
               'volumes': volumes, 'networks': ['office'],
               'mem_limit': host['Memory'], 'shm_size': host['ShmSize'], 'cpus': host['NanoCpus'] / 1e9,
               'entrypoint': source['Config'].get('Entrypoint'), 'command': source['Config'].get('Cmd')}
    health = source['Config'].get('Healthcheck')
    if health:
        # Compose must pass shell variables through to Docker, not interpolate
        # them from the maintenance host's unrelated environment.
        service['healthcheck'] = {'test': [part.replace('$', '$$') for part in health['Test']], **{name: str(health[key]) + 'ns'
            for name, key in [('interval', 'Interval'), ('timeout', 'Timeout'), ('start_period', 'StartPeriod')] if key in health},
            'retries': health['Retries']}
    return {'name': 'office', 'services': {'documentserver': service}, 'networks': {'office': {'name': NETWORK}},
            'volumes': {'office-fonts': {'external': True, 'name': fonts['Name']}}}


def target_boundary():
    require(TARGET.parent.resolve() == TARGET.parent and not TARGET.is_symlink(), 'TARGET_BOUNDARY')
    require(not SOURCE.is_symlink() and SOURCE.resolve() == SOURCE, 'SOURCE_BOUNDARY')


def state_path():
    return TARGET / 'migration.private.json'


def save_state(value):
    temporary = TARGET / 'migration.next.private.json'
    write_private(temporary, value)
    os.replace(temporary, state_path())


def prepare(expected):
    target_boundary()
    source = inspect(OLD)
    fonts = validate(source, NEW in names())
    require(source_fingerprint(source) == expected, 'SOURCE_FINGERPRINT_CHANGED')
    require(not TARGET.exists(), 'TARGET_ROOT_EXISTS')
    require(NETWORK not in run(['docker', 'network', 'ls', '--format', '{{.Name}}']).splitlines(), 'TARGET_NETWORK_EXISTS')
    require(len(json.loads(run(['docker', 'network', 'inspect', 'jadera-office-validation']))[0]['Containers']) == 1,
            'SHARED_SOURCE_NETWORK')
    size = 0
    for name in BINDS:
        # Refuse unsupported links/objects before taking the writer offline.
        tree_digest(SOURCE / name)
        size += sum(item.stat().st_size for item in (SOURCE / name).rglob('*') if item.is_file())
    require(shutil.disk_usage(TARGET.parent).free >= size * 3 + 1024 * 1024 * 1024, 'BACKUP_CAPACITY_REQUIRED')
    TARGET.mkdir(mode=0o700)
    for name in ['etc', 'deploy', 'backups']:
        (TARGET / name).mkdir(mode=0o700)
    for name in BINDS:
        (TARGET / name).mkdir(mode=0o700)
    write_private(TARGET / 'backups' / 'original-inspect.private.json', source)
    for filename in ['compose.yml', 'compose.override.yml', 'office.env', CONFIG]:
        item = SOURCE / filename
        require(item.is_file() and not item.is_symlink(), 'SOURCE_CONFIG_MISSING')
        shutil.copyfile(item, TARGET / 'backups' / filename)
        os.chmod(TARGET / 'backups' / filename, 0o600)
    # Preserve the original read permissions: docservice workers must still read
    # this existing non-secret configuration after the root entrypoint exits.
    shutil.copy2(SOURCE / CONFIG, TARGET / 'etc' / CONFIG)
    config_owner = (SOURCE / CONFIG).stat()
    os.chown(TARGET / 'etc' / CONFIG, config_owner.st_uid, config_owner.st_gid)
    descriptor = os.open(TARGET / 'etc' / 'engine.env', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as output:
        output.write('\n'.join(source['Config']['Env']) + '\n')
    write_private(TARGET / 'deploy' / 'compose.json', compose(source, fonts))
    run(['docker', 'compose', '-f', str(TARGET / 'deploy' / 'compose.json'), 'config', '--quiet'])
    run(['docker', 'image', 'inspect', IMAGE])
    save_state({'schema': 'office-host-migration/1', 'sourceFingerprint': expected, 'phase': 'prepared',
                'recoveryName': 'office-recovery-' + expected[:12], 'sourceId': source['Id']})
    return {'phase': 'prepared', 'sourceFingerprint': expected, 'target': str(TARGET), 'writerChanged': False}


def tree_digest(root):
    values = []
    for item in sorted(root.rglob('*')):
        metadata = item.lstat()
        if item.is_symlink():
            require(not Path(os.readlink(item)).is_absolute(), 'UNPORTABLE_DATA_SYMLINK')
            require(item.resolve().is_relative_to(root.resolve()), 'EXTERNAL_DATA_SYMLINK')
            body = ['link', os.readlink(item)]
        elif item.is_file():
            h = hashlib.sha256()
            with item.open('rb') as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    h.update(block)
            body = ['file', metadata.st_size, h.hexdigest()]
        else:
            require(item.is_dir(), 'UNSUPPORTED_DATA_OBJECT')
            body = ['directory']
        values.append([str(item.relative_to(root)), stat.S_IMODE(metadata.st_mode), metadata.st_uid, metadata.st_gid, body])
    return digest(values), len(values)


def sync_data(reverse=False):
    receipts = []
    for name in BINDS:
        source, destination = (TARGET / name, SOURCE / name) if reverse else (SOURCE / name, TARGET / name)
        require(source.is_dir() and not source.is_symlink() and destination.is_dir() and not destination.is_symlink(), 'DATA_BOUNDARY')
        run(['rsync', '-aHAX', '--numeric-ids', '--delete', str(source) + '/', str(destination) + '/'], timeout=300)
        left, count = tree_digest(source)
        right, _ = tree_digest(destination)
        require(left == right, 'DATA_HASH_MISMATCH')
        receipts.append({'mount': name, 'sha256': left, 'objects': count})
    return receipts


def healthy():
    for _ in range(90):
        value = inspect(NEW)
        if value['State']['Running']:
            p = subprocess.run(['docker', 'exec', NEW, 'curl', '--fail', '--max-time', '5', '--silent',
                                'http://127.0.0.1/healthcheck'], capture_output=True, text=True)
            if p.returncode == 0 and p.stdout.strip() == 'true':
                run(['docker', 'exec', NEW, 'curl', '--fail', '--max-time', '10', '--silent', '--output', '/dev/null',
                     'http://127.0.0.1/web-apps/apps/api/documents/api.js'])
                return
        time.sleep(3)
    raise MigrationError('OFFICE_HEALTH_FAILED')


def apply(expected):
    target_boundary()
    value = json.loads(state_path().read_text())
    require(value['sourceFingerprint'] == expected and value['phase'] == 'prepared', 'MIGRATION_PHASE_INVALID')
    source = inspect(OLD)
    validate(source, NEW in names())
    require(source_fingerprint(source) == expected, 'SOURCE_FINGERPRINT_CHANGED')
    # The native endpoint drains editors before the only writer is stopped.
    value['phase'] = 'draining'
    save_state(value)
    run(['docker', 'exec', OLD, 'curl', '--fail', '--max-time', '180', '--silent', '--request', 'PUT',
         'http://127.0.0.1:8000/internal/cluster/inactive'], timeout=190)
    run(['docker', 'stop', '--time', '120', OLD], timeout=135)
    value['phase'] = 'source_stopped'
    save_state(value)
    value['copies'] = sync_data()
    run(['tar', '--numeric-owner', '--acls', '--xattrs', '-cpf', str(TARGET / 'backups' / 'source-data.tar'),
         '-C', str(SOURCE), *BINDS], timeout=300)
    original_font = next(m for m in source['Mounts'] if m['Destination'] == FONT_TARGET)
    run(['tar', '--numeric-owner', '--acls', '--xattrs', '-cpf', str(TARGET / 'backups' / 'source-fonts.tar'),
         '-C', original_font['Source'], '.'], timeout=300)
    run(['docker', 'cp', OLD + ':/etc/onlyoffice/documentserver/local.json',
         str(TARGET / 'backups' / 'engine-local.private.json')])
    os.chmod(TARGET / 'backups' / 'engine-local.private.json', 0o600)
    run(['docker', 'rename', OLD, value['recoveryName']])
    value['phase'] = 'source_preserved'
    save_state(value)
    run(['docker', 'compose', '-f', str(TARGET / 'deploy' / 'compose.json'), 'up', '-d', '--no-build', '--pull', 'never'], timeout=120)
    value['phase'] = 'target_started'
    save_state(value)
    healthy()
    output = verify(expected)
    value['phase'] = 'complete'
    save_state(value)
    return {**output, 'phase': 'complete', 'copies': value['copies']}


def verify(expected):
    value = json.loads(state_path().read_text())
    require(value['sourceFingerprint'] == expected, 'SOURCE_FINGERPRINT_CHANGED')
    current = inspect(NEW)
    require(current['State']['Running'] and current['Config']['Image'] == IMAGE, 'TARGET_RUNTIME_INVALID')
    require(not inspect(value['recoveryName'])['State']['Running'], 'TWO_WRITERS')
    require(set(current['NetworkSettings']['Networks']) == {NETWORK}, 'TARGET_NETWORK_INVALID')
    for mount in current['Mounts']:
        if mount['Type'] == 'bind':
            require(Path(mount['Source']).is_relative_to(TARGET), 'PRODUCT_MOUNT_RETAINED')
    original = json.loads((TARGET / 'backups' / 'original-inspect.private.json').read_text())
    require(set(current['Config']['Env']) == set(original['Config']['Env']), 'ENVIRONMENT_CHANGED')
    require(current['HostConfig']['PortBindings'] == original['HostConfig']['PortBindings'], 'PORT_CHANGED')
    return {'sourceFingerprint': expected, 'target': str(TARGET), 'container': NEW,
            'singleWriter': True, 'environmentPreserved': True, 'imagePreserved': True, 'portPreserved': True}


def rollback(expected):
    target_boundary()
    value = json.loads(state_path().read_text())
    require(value['sourceFingerprint'] == expected and value['phase'] != 'rolled_back', 'MIGRATION_PHASE_INVALID')
    if NEW in names():
        if inspect(NEW)['State']['Running']:
            run(['docker', 'exec', NEW, 'curl', '--fail', '--max-time', '180', '--silent', '--request', 'PUT',
                 'http://127.0.0.1:8000/internal/cluster/inactive'], timeout=190)
            run(['docker', 'stop', '--time', '120', NEW], timeout=135)
        # Preserve every new write before returning to the old mount set.
        value['rollbackCopies'] = sync_data(reverse=True)
        run(['docker', 'rename', NEW, 'office-failed-' + expected[:12]])
    if value['recoveryName'] in names():
        run(['docker', 'rename', value['recoveryName'], OLD])
    run(['docker', 'start', OLD], timeout=120)
    value['phase'] = 'rolled_back'
    save_state(value)
    return {'phase': 'rolled_back', 'deltaPreserved': 'rollbackCopies' in value}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['inspect', 'prepare', 'apply', 'verify', 'rollback'])
    parser.add_argument('--expected', default='')
    args = parser.parse_args()
    if args.action == 'inspect':
        current = inspect(OLD)
        validate(current, NEW in names())
        result = {'readOnly': True, 'sourceFingerprint': source_fingerprint(current),
                  'source': str(SOURCE), 'target': str(TARGET), 'targetExists': TARGET.exists()}
    else:
        require(os.geteuid() == 0, 'ROOT_REQUIRED')
        require(len(args.expected) == 64 and all(c in '0123456789abcdef' for c in args.expected), 'EXPECTED_PLAN_REQUIRED')
        require(os.environ.get('OFFICE_MIGRATION_APPROVED_PLAN') == args.expected, 'PRODUCTION_REVIEW_REQUIRED')
        script_hash = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
        require(os.environ.get('OFFICE_MIGRATION_APPROVED_SCRIPT') == script_hash, 'APPROVED_SCRIPT_MISMATCH')
        with open('/run/lock/office-host-migration.lock', 'w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = globals()[args.action](args.expected)
    print(json.dumps({'ok': True, **result}))


if __name__ == '__main__':
    try:
        main()
    except (MigrationError, subprocess.TimeoutExpired, OSError, ValueError, KeyError) as error:
        print(json.dumps({'ok': False, 'code': str(error) if isinstance(error, MigrationError) else 'MIGRATION_STOPPED',
                          'recovery': 'Inspect protected state; use reviewed rollback to preserve target writes.'}))
        raise SystemExit(1)
