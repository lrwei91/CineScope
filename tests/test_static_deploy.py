import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('static_deploy', Path(__file__).resolve().parents[1] / 'deploy/linux/deploy.py')
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class StaticDeployTests(unittest.TestCase):
    def test_archive_cannot_write_outside_staging(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / 'source.tar.gz'
            with tarfile.open(archive, 'w:gz') as bundle:
                entry = tarfile.TarInfo('../escape')
                entry.size = 3
                bundle.addfile(entry, io.BytesIO(b'bad'))
            stage = root / 'stage'
            stage.mkdir()
            with self.assertRaisesRegex(RuntimeError, 'Unsafe'):
                deploy.unpack(archive, stage)
            self.assertFalse((root / 'escape').exists())

    def test_failed_http_verification_restores_previous_release(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            previous = root / 'releases' / ('a' * 40)
            previous.mkdir(parents=True)
            (root / 'current').symlink_to(previous)
            site = root / 'site'
            site.mkdir()
            (site / 'index.html').write_text('new')
            with patch.object(deploy, 'verify', side_effect=RuntimeError('unhealthy')):
                with self.assertRaisesRegex(RuntimeError, 'unhealthy'):
                    deploy.publish(site, 'b' * 40, root, 'http://localhost')
            self.assertEqual((root / 'current').resolve(), previous.resolve())
            self.assertFalse((root / 'releases' / ('b' * 40)).exists())

    def test_success_prunes_only_previous_release_after_verification(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            previous = root / 'releases' / ('a' * 40)
            previous.mkdir(parents=True)
            protected = root / 'releases/manual-backup'
            protected.mkdir()
            (root / 'current').symlink_to(previous)
            site = root / 'site'
            site.mkdir()
            with patch.object(deploy, 'verify') as verify:
                deploy.publish(site, 'b' * 40, root, 'http://localhost')
                verify.assert_called_once()
            self.assertEqual((root / 'current/.deployed-revision').read_text().strip(), 'b' * 40)
            self.assertFalse(previous.exists())
            self.assertTrue(protected.exists())

    def test_validates_repository_verify_url_and_rejects_escaping_symlinks_and_shell(self):
        self.assertEqual(deploy.validate_repository('lrwei91/CineScope'), 'lrwei91/CineScope')
        for bad_repo in ('../evil/repo', 'lrwei91/CineScope;rm -rf /', 'onlyone', ''):
            with self.assertRaises(ValueError):
                deploy.validate_repository(bad_repo)

        self.assertEqual(deploy.validate_verify_base_url('http://127.0.0.1:18081/'), 'http://127.0.0.1:18081')
        for bad_url in ('file:///etc/passwd', 'ftp://example.com', 'not-a-url'):
            with self.assertRaises(ValueError):
                deploy.validate_verify_base_url(bad_url)

        with self.assertRaises(ValueError):
            deploy.run('echo', 'hi', shell=True)

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            outside = root / 'secret.txt'
            outside.write_text('secret', encoding='utf-8')
            site = root / 'site'
            site.mkdir()
            (site / 'leak.txt').symlink_to(outside)
            with self.assertRaisesRegex(RuntimeError, 'Escaping symlink'):
                deploy.publish(site, 'c' * 40, root / 'deploy-root', 'http://127.0.0.1:18081')

            # switch_link 禁止指向 releases/ 之外
            with self.assertRaises(ValueError):
                deploy.switch_link(root / 'deploy-root', outside)

    def test_nginx_static_inc_declares_gzip_static_manifest_and_security_headers(self):
        inc = (Path(__file__).resolve().parents[1] / 'deploy/linux/cinescope-static.inc').read_text(encoding='utf-8')
        self.assertIn('gzip_static on;', inc)
        self.assertIn('application/manifest+json', inc)
        self.assertIn('X-Content-Type-Options nosniff always;', inc)
        self.assertIn('Referrer-Policy', inc)
        self.assertIn('location ~ /\\. { deny all; }', inc)
        self.assertIn('image/avif avif;', inc)
