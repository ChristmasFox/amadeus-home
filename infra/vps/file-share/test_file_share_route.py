"""Exercise the Caddy candidate generator without running the remote installer."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent
CODE = (ROOT / "install-remote.sh").read_text().split("<<'PYCODE'\n", 1)[1].split("\nPYCODE", 1)[0]
CODE = CODE.replace("/etc/caddy/Caddyfile", "Caddyfile").replace("/tmp/share.caddy", "share.caddy")
OTHER = "other.example {\n    respond 204\n}\n"
SITE = "share.nyannyan.top {\n"
MARKERS = "# BEGIN amadeus-file-share\nold\n# END amadeus-file-share\n"
RELAY = "    import /etc/caddy/amadeus-collector.caddy\n"
FALLBACK = "    handle {\n        respond 404\n    }\n}\n"


class FileShareRouteTest(unittest.TestCase):
    def render(self, config, fail=False):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / "Caddyfile").write_text(config)
            (path / "share.caddy").write_text("new\n")
            result = subprocess.run([sys.executable, "-I", "-c", CODE, "candidate"],
                                    cwd=path, capture_output=True, text=True)
            if fail:
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((path / "candidate").exists())
            else:
                self.assertEqual(result.returncode, 0, result.stderr)
                return (path / "candidate").read_text()

    def test_refresh_and_initial_install_are_idempotent(self):
        first = self.render(OTHER)
        self.assertEqual(self.render(first), first)
        for sibling in ("", RELAY):
            config = OTHER + SITE + MARKERS + sibling + FALLBACK + OTHER
            self.assertEqual(self.render(config), config.replace("old", "new"))

    def test_legacy_share_domain_migration(self):
        config = OTHER + "file.nyannyan.top {\n" + MARKERS + FALLBACK
        self.assertEqual(self.render(config), OTHER + SITE + MARKERS.replace("old", "new") + FALLBACK)

    def test_unknown_routes_and_partial_markers_are_not_rewritten(self):
        for bad in (RELAY * 2, "    import /etc/caddy/unknown.caddy\n", RELAY + "    respond 200\n"):
            self.render(SITE + MARKERS + bad + FALLBACK, fail=True)
        for bad in ("", MARKERS * 2, MARKERS.split("old")[0]):
            self.render(SITE + bad + FALLBACK, fail=True)
        self.render(SITE + MARKERS + RELAY + FALLBACK + SITE + FALLBACK, fail=True)
        self.render("unrelated-" + SITE + MARKERS + FALLBACK, fail=True)


if __name__ == "__main__":
    unittest.main()
