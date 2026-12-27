import importlib.util
import tempfile
import unittest
from pathlib import Path
try:
    from PIL import Image
except ImportError:
    Image = None

@unittest.skipIf(Image is None, 'Pillow is required for the optional thumbnail build')
class ThumbnailTests(unittest.TestCase):
    def test_dimensions_original_preservation_and_unique_paths(self):
        spec = importlib.util.spec_from_file_location('poster_thumbs', Path(__file__).resolve().parents[1] / 'scripts/build-poster-thumbnails.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            source = root / 'posters'
            source.mkdir()
            Image.new('RGBA', (1200, 1800), (30, 60, 90, 180)).save(source / 'cover.png')
            original = (source / 'cover.png').read_bytes()
            (source / 'ignored.png').symlink_to(source / 'cover.png')
            result = module.build(source, root / 'thumbs')
            self.assertEqual(result['count'], 1)
            self.assertEqual((source / 'cover.png').read_bytes(), original)
            with Image.open(root / 'thumbs/cover.png.jpg') as image:
                self.assertEqual(image.size, (360, 540))
                self.assertEqual(image.mode, 'RGB')
                self.assertTrue(image.info.get('progressive'))
            self.assertIsInstance(result['avif_supported'], bool)
            if not result['avif_supported']:
                self.assertEqual(result['avif_count'], 0)
            avif_path = root / 'thumbs/cover.png.avif'
            if result['avif_count'] > 0:
                self.assertTrue(avif_path.exists())
                self.assertGreater(avif_path.stat().st_size, 0)
                self.assertEqual(avif_path.stat().st_size, result['avif_bytes'])
            else:
                self.assertFalse(avif_path.exists())
            with self.assertRaises(ValueError):
                module.build(source, source / 'nested')

    def test_avif_probe_and_size_guard(self):
        spec = importlib.util.spec_from_file_location('poster_thumbs', Path(__file__).resolve().parents[1] / 'scripts/build-poster-thumbnails.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.assertIsInstance(module.detect_avif_support(), bool)
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            source = root / 'posters'
            source.mkdir()
            # 使用带纹理的图片，避免纯色图 JPEG 极小导致 AVIF 被体积守卫跳过。
            width, height = 600, 900
            image = Image.new('RGB', (width, height))
            pixels = image.load()
            for y in range(height):
                for x in range(width):
                    pixels[x, y] = ((x * 7 + y * 3) % 256, (x * 5 + y * 11) % 256, (x * 13 + y) % 256)
            image.save(source / 'textured.jpg', quality=92)
            result = module.build(source, root / 'thumbs')
            self.assertEqual(result['count'], 1)
            avif_path = root / 'thumbs/textured.jpg.avif'
            if result['avif_supported']:
                # 全量覆盖：即使单张 AVIF 仍大于 JPEG 也保留文件，不留单图 404 空洞。
                self.assertEqual(result['avif_count'], 1)
                self.assertTrue(avif_path.exists())
                self.assertEqual(result['avif_bytes'], avif_path.stat().st_size)
            else:
                self.assertEqual(result['avif_count'], 0)
                self.assertFalse(avif_path.exists())
            disabled = module.build(source, root / 'thumbs-jpeg-only', build_avif=False)
            self.assertFalse(disabled['avif_supported'])
            self.assertEqual(disabled['avif_count'], 0)
            self.assertFalse((root / 'thumbs-jpeg-only/textured.jpg.avif').exists())

    def test_large_avif_keeps_file_without_hole(self):
        spec = importlib.util.spec_from_file_location('poster_thumbs', Path(__file__).resolve().parents[1] / 'scripts/build-poster-thumbnails.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            source = root / 'posters'
            source.mkdir()
            # 纯色小图 JPEG 极小，AVIF 即使降到 q38 仍可能更大，用于验证不删洞。
            Image.new('RGB', (24, 36), '#000000').save(source / 'tiny.jpg', quality=90)
            result = module.build(source, root / 'thumbs')
            self.assertEqual(result['count'], 1)
            avif_path = root / 'thumbs/tiny.jpg.avif'
            if result['avif_supported']:
                self.assertEqual(result['avif_count'], 1)
                self.assertTrue(avif_path.exists())
                self.assertGreater(avif_path.stat().st_size, 0)
                self.assertEqual(result['avif_bytes'], avif_path.stat().st_size)
            else:
                self.assertEqual(result['avif_count'], 0)
                self.assertFalse(avif_path.exists())
