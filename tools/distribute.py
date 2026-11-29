"""Assemble binaries from the public release tree; private installation files stay outside it."""
import hashlib
import json
import shutil
import subprocess
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
out = root / "release"
out.mkdir(exist_ok=True)
version = json.loads((root / "package.json").read_text(encoding="utf8"))["version"]
subprocess.run(["node", "tools/package.mjs"], cwd=root, check=True)
subprocess.run([__import__("sys").executable, "tools/check-package.py"], cwd=root, check=True)
top = [".dockerignore", ".env.example", ".gitattributes", ".gitignore", "Dockerfile",
       "README.md", "bindings.example.json", "compose.yaml", "package.json", "server.mjs"]
sources = [root / name for name in top]
folders = {"lib": {"mjs"}, "tests": {"mjs"}, "tools": {"mjs", "py"}, "coverage": {"csv"},
           "workflows": {"json"}, "web": {"html", "js", "css", "svg", "jpg", "webp"},
           "widget": {"js", "json", "png"}, "docs": {"md", "png"}, "deploy": {"sh"}}
for folder, extensions in folders.items():
    sources.extend(p for p in (root / folder).rglob("*")
                   if p.is_file() and p.suffix.lstrip(".") in extensions and not p.is_symlink())
sources.append(root / "deploy" / "Caddyfile")
server = out / f"MySteps-Server-{version}.zip"
with zipfile.ZipFile(server, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    for file in sorted(sources):
        name = file.relative_to(root).as_posix()
        info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
        info.create_system = 3
        info.external_attr = (0o100755 if name.endswith(".sh") else 0o100644) << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        data = file.read_bytes()
        if file.suffix not in {".png", ".webp", ".jpg"}:
            data = data.replace(b"\r\n", b"\n")
        archive.writestr(info, data)
logo = out / "MySteps-logo.png"
shutil.copyfile(root / "widget" / "images" / "logo_main.png", logo)
required = [out / "widget.zip", server, logo,
            out / f"MySteps-Install-{version}.pdf", out / f"MySteps-Coverage-{version}.xlsx"]
if all(f.is_file() for f in required):
    sums = "".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in required)
    (out / "SHA256SUMS.txt").write_text(sums, encoding="utf8", newline="\n")
print(f"{server.name} · {len(sources)} файлов")
