import hashlib
import io
import tarfile
import unittest
import scan

class Scanner(unittest.TestCase):
    def setUp(self):
        self.marker = b"check-" * 8
        self.label = b"-----BEGIN " + b"PRIVATE KEY-----"
        self.name = "parser.js"
        self.sample = b"format=" + self.label
        self.original = scan.KNOWN
        scan.KNOWN = {self.name: hashlib.sha256(self.sample).hexdigest()}

    def tearDown(self):
        scan.KNOWN = self.original

    def inspect(self, payload, name="parser.js"):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as archive:
            info = tarfile.TarInfo(name)
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
        buf.seek(0)
        return scan.scan_archive(buf, [self.marker])

    def test_exact(self):
        self.assertEqual(self.inspect(self.sample), (1, 1))

    def test_changed(self):
        with self.assertRaises(ValueError):
            self.inspect(self.sample + b"!")

    def test_wrong_path(self):
        with self.assertRaises(ValueError):
            self.inspect(self.sample, "other.js")

    def test_marker_even_with_trusted_hash(self):
        data = self.sample + self.marker
        scan.KNOWN[self.name] = hashlib.sha256(data).hexdigest()
        with self.assertRaises(ValueError):
            self.inspect(data)

    def test_boundaries(self):
        for token in (self.marker, self.label, b"-----BEGIN RSA " + b"PRIVATE KEY-----"):
            with self.assertRaises(ValueError):
                self.inspect(b" " * 65529 + token)

    def test_metadata(self):
        with self.assertRaises(ValueError):
            scan.check(io.BytesIO(self.sample), [self.marker])

    def test_truncated(self):
        with self.assertRaises(tarfile.TarError):
            scan.scan_archive(io.BytesIO(b"bad"), [self.marker])

unittest.main()
