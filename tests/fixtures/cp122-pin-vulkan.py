"""CP-stm-122: derive per-file pins from the pinned Vulkan ZIP, without executing or extracting it."""
import hashlib
import json
import sys
import zipfile
from pathlib import Path

root = Path(sys.argv[1])
archive = root / "llama-b11811-bin-win-vulkan-x64.zip"
raw = archive.read_bytes()
assert len(raw) == 36_868_130
assert hashlib.sha256(raw).hexdigest() == "92fd55324c0e9f3660a5b0a7e9a98941e749b7172d50520b9b190c8e297c5c3a"
files = []
with zipfile.ZipFile(archive) as bundle:
    for entry in sorted(bundle.infolist(), key=lambda item: item.filename):
        if entry.is_dir():
            continue
        assert Path(entry.filename).name == entry.filename and "\\" not in entry.filename
        data = bundle.read(entry)
        assert len(data) == entry.file_size
        # Also establish that the owner's inspected extracted copy is the same supply.
        assert (root / "llama-b11811-bin-win-vulkan-x64" / entry.filename).read_bytes() == data
        files.append([entry.filename, len(data), hashlib.sha256(data).hexdigest()])
manifest = json.dumps(files, separators=(",", ":")).encode("utf-8")
print(json.dumps({"files": files, "extractedBytes": sum(row[1] for row in files),
                  "filesSha256": hashlib.sha256(manifest).hexdigest()}, indent=2))
