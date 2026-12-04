"""Runs scripts/install.sh against a local stand-in for the Roku installer.

The reply wording is this project's understanding of Roku's installer, so these
tests check the script's handling, not a real device.
"""

import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).parent.parent


class FakeRoku(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        status, reply = self.server.reply
        if "Authorization" not in self.headers:
            status, reply = 401, b""
        elif b"PK\x03\x04" in body:
            self.server.received_zip = True
        self.send_response(status)
        if status == 401:
            self.send_header("WWW-Authenticate", 'Digest qop="auth", realm="rokudev", nonce="1"')
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)

    def log_message(self, *args):
        pass


class InstallTests(unittest.TestCase):
    def setUp(self):
        # A copy, so a test run never replaces the real build.
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.project = Path(folder.name)
        shutil.copytree(ROOT / "scripts", self.project / "scripts")
        for name in ("source", "components", "images", "data"):
            (self.project / name).mkdir()
        (self.project / "manifest").write_text("title=Test\n")

    def install(self, status, reply):
        server = HTTPServer(("127.0.0.1", 0), FakeRoku)
        server.reply, server.received_zip = (status, reply), False
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            result = self.run_script(ROKU_IP=f"127.0.0.1:{server.server_port}", ROKU_PASSWORD="a 'b\" c")
        finally:
            server.shutdown()
            server.server_close()
        self.received_zip = server.received_zip
        return result

    def run_script(self, **settings):
        env = {k: v for k, v in os.environ.items() if not k.startswith("ROKU_")}
        return subprocess.run(
            ["/bin/sh", str(self.project / "scripts/install.sh")],
            env={**env, "LC_ALL": "en_US.UTF-8", **settings},
            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30,
        )

    def test_confirmed_install_succeeds(self):
        result = self.install(200, b"<font>Install Success.</font>")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Installed on", result.stdout)
        self.assertTrue(self.received_zip)

    def test_identical_version_is_reported_as_already_installed(self):
        result = self.install(200, b"Identical to previous version -- not replacing.")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("already installed", result.stdout)

    def test_rejected_app_shows_reason_without_control_or_invalid_bytes(self):
        result = self.install(200, b"\xff\x1b[2J<b>Install Failure: Compilation Failed.</b>")
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("Installed on", result.stdout)
        self.assertIn("Compilation Failed", result.stderr)
        self.assertNotIn("\x1b", result.stderr)

    def test_unrelated_device_gets_an_address_hint(self):
        result = self.install(404, b"Not Found")
        self.assertEqual(result.returncode, 1)
        self.assertIn("not another device", result.stderr)

    def test_wrong_password_is_named(self):
        result = self.install(401, b"")
        self.assertEqual(result.returncode, 1)
        self.assertIn("rejected the developer password", result.stderr)

    def test_missing_address_explains_where_to_find_it(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn("Settings > Network > About", result.stderr)


if __name__ == "__main__":
    unittest.main()
