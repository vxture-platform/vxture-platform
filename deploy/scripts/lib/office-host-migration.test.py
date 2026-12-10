#!/usr/bin/env python3
"""Verify the fixed Office host plan without touching Docker or a remote host.

@package @vxture/repo
@layer Infrastructure
@category test
@author AI-Generated
@date 2026-12-10
"""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

if sys.platform == 'win32':
    sys.modules['fcntl'] = types.SimpleNamespace()
source = Path(__file__).parents[1] / '53-migrate-office-host.py'
spec = importlib.util.spec_from_file_location('office_migration', source)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def fixture():
    return {'Name': '/' + m.OLD, 'Id': 'a' * 64, 'Image': 'sha256:' + 'b' * 64,
            'State': {'Running': True},
            'Config': {'Image': m.IMAGE, 'Hostname': 'old-hostname', 'Env': ['JWT_ENABLED=true', 'JWT_SECRET=synthetic-private'],
                       'Entrypoint': ['/bin/engine'], 'Cmd': None,
                       'Healthcheck': {'Test': ['CMD', 'health'], 'Interval': 30000000000, 'Timeout': 5000000000, 'StartPeriod': 60000000000, 'Retries': 5}},
            'HostConfig': {'Privileged': False, 'Devices': [], 'Links': [], 'Memory': 6442450944,
                           'NanoCpus': 2000000000, 'ShmSize': 1073741824,
                           'PortBindings': {'80/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '3130'}]},
                           'RestartPolicy': {'Name': 'unless-stopped'}},
            'NetworkSettings': {'Networks': {'jadera-office-validation': {}}},
            'Mounts': [{'Type': 'bind', 'Source': str(m.SOURCE / name), 'Destination': target, 'RW': True}
                       for name, target in m.BINDS.items()] +
                      [{'Type': 'bind', 'Source': str(m.SOURCE / m.CONFIG), 'Destination': m.CONFIG_TARGET, 'RW': False},
                       {'Type': 'volume', 'Name': 'existing-font-volume', 'Source': '/fixed/volume/fonts', 'Destination': m.FONT_TARGET, 'RW': True}]}


class OfficeMigration(unittest.TestCase):
    def test_exact_runtime_and_font_volume_are_recognized(self):
        self.assertEqual(m.validate(fixture())['Name'], 'existing-font-volume')

    def test_bad_inputs_fail_before_any_host_write(self):
        changes = [('State', {'Running': False}), ('Name', '/other'), ('Mounts', []),
                   ('NetworkSettings', {'Networks': {'other': {}}})]
        for key, value in changes:
            with self.subTest(key=key):
                item = fixture()
                item[key] = value
                with self.assertRaises(m.MigrationError):
                    m.validate(item)
        with self.assertRaises(m.MigrationError):
            m.validate(fixture(), target_exists=True)

    def test_changed_image_port_privilege_mount_or_environment_rejects(self):
        for change in ['image', 'port', 'privilege', 'bind', 'secret']:
            item = fixture()
            if change == 'image': item['Config']['Image'] = 'other-image'
            if change == 'port': item['HostConfig']['PortBindings']['80/tcp'][0]['HostPort'] = '0'
            if change == 'privilege': item['HostConfig']['Privileged'] = True
            if change == 'bind': item['Mounts'][0]['Source'] = '/other/data'
            if change == 'secret': item['Config']['Env'].append('JWT_SECRET=bad\nvalue')
            with self.subTest(change=change), self.assertRaises(m.MigrationError):
                m.validate(item)

    def test_target_config_preserves_engine_port_fonts_and_resource_limits(self):
        item = fixture()
        config = m.compose(item, m.validate(item))
        service = config['services']['documentserver']
        self.assertEqual(config['name'], 'office')
        self.assertEqual(service['container_name'], m.NEW)
        self.assertEqual(service['image'], m.IMAGE)
        self.assertEqual(service['hostname'], item['Config']['Hostname'])
        self.assertEqual(service['mem_limit'], item['HostConfig']['Memory'])
        self.assertEqual(service['cpus'], 2)
        self.assertEqual(service['ports'], [{'target': 80, 'published': '3130', 'host_ip': '127.0.0.1', 'protocol': 'tcp'}])
        self.assertEqual(config['volumes']['office-fonts'], {'external': True, 'name': 'existing-font-volume'})
        self.assertTrue(all('/srv/md0/bidproposal' not in str(v) for v in service['volumes']))
        self.assertNotIn('synthetic-private', json.dumps(config))
        self.assertEqual(service['env_file'][0]['format'], 'raw')

    def test_source_plan_includes_config_and_secret_drift_without_printing_values(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(m, 'SOURCE', Path(temp)):
            for name in ['compose.yml', 'compose.override.yml', 'office.env', m.CONFIG]:
                (Path(temp) / name).write_text('synthetic')
            original = m.source_fingerprint(fixture())
            (Path(temp) / 'office.env').write_text('changed')
            self.assertNotEqual(original, m.source_fingerprint(fixture()))
            self.assertEqual(len(original), 64)

    def test_health_shell_variables_are_preserved_for_the_engine(self):
        item = fixture()
        item['Config']['Healthcheck']['Test'] = ['CMD-SHELL', 'test "$ONLYOFFICE_DATA_CONTAINER" != true']
        config = m.compose(item, m.validate(item))
        self.assertEqual(config['services']['documentserver']['healthcheck']['test'],
                         ['CMD-SHELL', 'test "$$ONLYOFFICE_DATA_CONTAINER" != true'])
        self.assertEqual(item['Config']['Healthcheck']['Test'][1], 'test "$ONLYOFFICE_DATA_CONTAINER" != true')

    def test_data_hash_detects_loss_and_rejects_external_links(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'file').write_bytes(b'known immutable content')
            first, count = m.tree_digest(root)
            self.assertEqual(count, 1)
            (root / 'file').write_bytes(b'changed')
            self.assertNotEqual(first, m.tree_digest(root)[0])
            if sys.platform != 'win32':
                (root / 'escape').symlink_to('/etc/passwd')
                with self.assertRaises(m.MigrationError): m.tree_digest(root)

    def test_docker_enumeration_order_does_not_change_the_reviewed_plan(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(m, 'SOURCE', Path(temp)):
            for name in ['compose.yml', 'compose.override.yml', 'office.env', m.CONFIG]:
                (Path(temp) / name).write_text('synthetic')
            item = fixture()
            first = m.source_fingerprint(item)
            item['Mounts'].reverse()
            item['Config']['Env'].reverse()
            self.assertEqual(m.source_fingerprint(item), first)

    def test_failed_subprocess_output_never_becomes_an_error_message(self):
        response = types.SimpleNamespace(returncode=1, stdout='private secret', stderr='private secret')
        with patch.object(m.subprocess, 'run', return_value=response):
            with self.assertRaisesRegex(m.MigrationError, '^HOST_OPERATION_FAILED$'):
                m.run(['harmless-command'])

    def test_rollback_stops_new_writer_and_syncs_delta_before_old_writer_starts(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(m, 'TARGET', Path(temp)), patch.object(m, 'target_boundary'):
            value = {'sourceFingerprint': 'a' * 64, 'phase': 'complete', 'recoveryName': 'office-recovery-a'}
            m.write_private(m.state_path(), value)
            calls = []
            def operation(args, **kwargs):
                calls.append(args)
                return ''
            def sync(**kwargs):
                self.assertTrue(kwargs['reverse'])
                calls.append(['sync-new-delta-to-old'])
                return [{'sha256': 'verified'}]
            with patch.object(m, 'names', return_value=[m.NEW, value['recoveryName']]), \
                 patch.object(m, 'inspect', return_value={'State': {'Running': True}}), \
                 patch.object(m, 'run', side_effect=operation), patch.object(m, 'sync_data', side_effect=sync):
                result = m.rollback('a' * 64)
            stop = next(i for i, args in enumerate(calls) if args[:2] == ['docker', 'stop'])
            delta = calls.index(['sync-new-delta-to-old'])
            start = calls.index(['docker', 'start', m.OLD])
            self.assertLess(stop, delta)
            self.assertLess(delta, start)
            self.assertTrue(result['deltaPreserved'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
