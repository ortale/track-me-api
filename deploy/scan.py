"""Scan stdin without extracting any files or emitting matching content."""
import hashlib
import json
import pathlib
import re
import sys
import tarfile

# Exact upstream files only. jose recognizes the PKCS8 label; npm illustrates
# syntax with XXXX. No exemption ever applies to actual deployment values.
# dotenv uses ellipses. GnuTLS contains upstream key material in the pinned
# Debian layer 4f533ded4139 (linux/amd64). Never trust these by filename alone.
KNOWN = {
    "app/node_modules/dotenv/README.md": "770164cf84b59958f2dc65a5c8be0cdb6497a521bbaf83da43f0908e25a9edd0",
    "usr/lib/x86_64-linux-gnu/libgnutls.so.30.34.3": "779b25d20249988bea2c1aa6bbeb218f5ae7ea8a9d30ce4f54ea37372965cc4b",
    "app/node_modules/jose/dist/webapi/key/import.js": "ab2f57a9db99e8d48451a8d0a8adf75379381f65b0e3e28ba6c02aa5bb3ee5fa",
    "usr/local/lib/node_modules/npm/man/man7/config.7": "1a3c64eba3b9cd6c247b04fe853e275ac153f7c0e9e3078eac048c761f2f2fbd",
    "usr/local/lib/node_modules/npm/docs/output/using-npm/config.html": "d181504be3dd54453c945c017f97ba272a6a20c4c6774c7ec40705a68a2417d2",
    "usr/local/lib/node_modules/npm/docs/content/using-npm/config.md": "7c0fe0a881b8a7e62a52f3b379d54ee3b8836fcca5834e63daea7f87521fef86",
    "usr/local/lib/node_modules/npm/node_modules/@npmcli/config/lib/definitions/definitions.js": "762f20dd1b7f982bcf8bd0ebab269e56e9fe58f444dd6b91f371f1fa52c00852",
}
HEADER = re.compile(rb"-----BEGIN (?:[A-Z0-9 ]{1,48} )?PRIVATE KEY-----")


def check(stream, markers, name=None):
    digest = hashlib.sha256()
    tail = b""
    label = False
    overlap = max(128, max(map(len, markers)))
    while chunk := stream.read(65536):
        digest.update(chunk)
        data = tail + chunk
        if any(value in data for value in markers):
            raise ValueError("Deployment credential detected")
        label |= bool(HEADER.search(data))
        tail = data[-overlap:]
    if label and (name not in KNOWN or digest.hexdigest() != KNOWN[name]):
        raise ValueError("Unrecognized private-key marker")
    return int(label)


def scan_archive(stream, markers):
    count = known = 0
    with tarfile.open(fileobj=stream, mode="r|*") as archive:
        for entry in archive:
            if entry.isfile():
                count += 1
                known += check(archive.extractfile(entry), markers, entry.name.removeprefix("./"))
    if not count:
        raise ValueError("Empty filesystem")
    return count, known


def main():
    root = pathlib.Path("/opt/tm2d/private")
    markers = [(root / k).read_bytes().strip() for k in ("runtime", "admin", "migration")]
    markers.extend(v.encode() for v in json.loads((root / "jwt").read_text()).values())
    markers.append((root.parent / "ca/backup").read_bytes().strip())
    for key in ("db_key", "edge_key"):
        markers.append((root / key).read_bytes().splitlines()[1])
    if min(map(len, markers)) < 24:
        raise ValueError("Invalid marker configuration")
    if sys.argv[1:] == ["--export"]:
        total, known = scan_archive(sys.stdin.buffer, markers)
        # Drain tar padding so the exporting process can finish normally.
        check(sys.stdin.buffer, markers)
        print("Export clean, files scanned", total, "verified upstream label files", known)
    elif not sys.argv[1:]:
        check(sys.stdin.buffer, markers)
        print("No deployment markers")
    else:
        raise ValueError("Unknown scan mode")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Scan failed: unexpected marker, invalid input or unreadable stream")
