"""Check the distributable widget, including the actual AMD entry point."""
import json
import subprocess
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
with zipfile.ZipFile(root / "release" / "widget.zip") as package:
    assert package.testzip() is None
    names = set(package.namelist())
    assert names == {"script.js", "manifest.json", "i18n/ru.json", "style.css",
                     "images/logo.png", "images/logo_main.png", "images/logo_medium.png",
                     "images/logo_min.png", "images/logo_small.png", "mark.svg", "field.jpg",
                     "title-light.webp", "title-light-still.webp"}
    manifest = json.loads(package.read("manifest.json"))
    assert manifest["widget"]["version"] == json.loads((root / "package.json").read_text())["version"]
    assert manifest["locations"] == ["lcard-1", "settings"]
    script = package.read("script.js")
    assert b"/* @shared-card */" not in script and b"function paintRun" in script
    subprocess.run(["node", "--check", "-"], input=script, check=True)
print("ZIP, AMD, manifest, локализация и изображения проверены.")
