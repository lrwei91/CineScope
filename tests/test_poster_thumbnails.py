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
            with self.assertRaises(ValueError):
                module.build(source, source / 'nested')
