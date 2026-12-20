"""Check the complete static artifact. Optionally pass an already built directory."""
from html.parser import HTMLParser
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from urllib.parse import unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_site

SITE = Path(sys.argv.pop()).resolve() if len(sys.argv) == 2 else None


class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []
        self.ids = set()

    def handle_starttag(self, tag, attrs):
        for name, value in attrs:
            if name in ('href', 'src'):
                self.urls.append((tag, value))
            if name == 'id':
                self.ids.add(value)


class StaticSite(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if SITE:
            cls.root = SITE
        else:
            tmp = TemporaryDirectory()
            cls.addClassCleanup(tmp.cleanup)
            cls.root = Path(tmp.name).resolve() / 'public'
            build_site.publish(cls.root)

    def test_local_navigation_and_assets(self):
        pages = {}
        for path in self.root.rglob('*.html'):
            page = pages[path] = Links()
            html = path.read_text(encoding='utf8')
            self.assertNotIn('即将上线', html)
            page.feed(html)
        self.assertEqual(len(list((self.root / 'prototype/pages').glob('*.html'))), 24)
        home = self.root / 'index.html'
        for target in ('prd.html', 'prototype/index.html', 'replay/index.html',
                       'cases/exp13.html', 'cases/exp15.html', 'cases/economics.html',
                       'cases/context.html', 'cases/language.html'):
            self.assertIn(('a', target), pages[home].urls)
        for path, page in pages.items():
            for tag, url in page.urls:
                link = urlsplit(url)
                if link.scheme == 'data' or (tag == 'a' and link.scheme in ('http', 'https')):
                    continue
                file = (path.parent / unquote(link.path)).resolve() if link.path else path
                self.assertTrue(file.is_relative_to(self.root) and file.is_file(), (path, url))
                if link.fragment:
                    self.assertIn(unquote(link.fragment), pages[file].ids, (path, url))
        print(f'pages={len(pages)} links={sum(len(p.urls) for p in pages.values())}')

    def test_replays(self):
        for key in ('refund-review', 'address-handoff', 'refund-invoice'):
            data = json.loads((self.root / f'replay/replays/{key}.json').read_bytes())
            self.assertEqual(data['replay_id'], key)
            self.assertGreater(len(data['frames']), 1)


if __name__ == '__main__':
    unittest.main()
