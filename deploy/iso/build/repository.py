"""Fail closed at the media boundary unless the local DEB repo matches its plan."""
import gzip
import hashlib
import json
from pathlib import Path, PurePosixPath
import re

REQUIRED_PACKAGES = {"freeradius", "freeradius-rest", "freeradius-utils", "ca-certificates", "openssl", "xz-utils", "iproute2", "python3"}


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def regular(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Required regular repository file is missing: {path.name}")
    return path


def paragraphs(text):
    fields, current = {}, None
    for line in text.splitlines() + [""]:
        if not line:
            if fields:
                yield fields
                fields, current = {}, None
        elif line[0].isspace():
            if current is None:
                raise ValueError("Malformed repository index continuation")
            fields[current] += "\n" + line
        else:
            name, separator, value = line.partition(":")
            if not separator or name in fields:
                raise ValueError("Malformed or duplicate repository index field")
            fields[name], current = value.lstrip(), name


def verify_repository(directory):
    directory = Path(directory)
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError("A regular local repository directory is required")
    manifest = json.loads(regular(directory / "manifest.json").read_text(encoding="utf-8"))
    base = manifest.get("target_base")
    if manifest.get("format") != 1 or manifest.get("architecture") != "amd64" or manifest.get("apt_resolved") is not True or manifest.get("solver") != "apt":
        raise ValueError("Release media requires real Linux APT resolution")
    if not isinstance(base, dict) or not re.fullmatch(r"[a-f0-9]{64}", str(base.get("dpkg_status_sha256", ""))) or type(base.get("installed_package_count")) is not int or base["installed_package_count"] < 3:
        raise ValueError("Release media requires the exact ISO target status provenance")
    if manifest.get("preserve_installed_roots") is not True or manifest.get("allow_removals") is not False or not REQUIRED_PACKAGES.issubset(set(manifest.get("roots", []))):
        raise ValueError("The repository plan must preserve the installed base and satisfy all appliance roots")
    indexes = manifest.get("repository_sha256", {})
    for name in ("Packages", "Packages.gz"):
        if not re.fullmatch(r"[a-f0-9]{64}", str(indexes.get(name, ""))) or digest(regular(directory / name)) != indexes[name]:
            raise ValueError(f"Repository index checksum differs: {name}")
    index = (directory / "Packages").read_bytes()
    if len(index) > 32 * 1024 * 1024 or gzip.decompress((directory / "Packages.gz").read_bytes()) != index:
        raise ValueError("Compressed and plain repository indexes disagree")
    selected = {}
    packages = manifest.get("packages")
    if not isinstance(packages, list) or not packages:
        raise ValueError("The repository package plan is empty")
    for package in packages:
        filename = PurePosixPath(package.get("Filename", "")).name
        if not re.fullmatch(r"[A-Za-z0-9_.+:%~=-]+\.deb", filename) or filename in selected:
            raise ValueError("Unsafe or duplicate planned DEB filename")
        if package.get("Architecture") not in ("amd64", "all") or not re.fullmatch(r"[a-f0-9]{64}", str(package.get("SHA256", ""))):
            raise ValueError("Invalid planned DEB architecture or checksum")
        path = regular(directory / filename)
        if str(path.stat().st_size) != str(package.get("Size")) or digest(path) != package["SHA256"]:
            raise ValueError(f"Planned DEB bytes differ: {filename}")
        selected[filename] = package
    if {path.name for path in directory.glob("*.deb")} != set(selected):
        raise ValueError("The repository contains stale or unplanned DEB files")
    indexed = set()
    for entry in paragraphs(index.decode("utf-8")):
        filename = entry.get("Filename", "")
        if not re.fullmatch(r"\./[A-Za-z0-9_.+:%~=-]+\.deb", filename):
            raise ValueError("The repository index must contain local DEB paths only")
        filename = filename[2:]
        if filename not in selected or filename in indexed:
            raise ValueError("The repository index contains unplanned or duplicate DEBs")
        if any(str(entry.get(key)) != str(selected[filename].get(key)) for key in ("Package", "Version", "Architecture", "Size", "SHA256")):
            raise ValueError("The repository index disagrees with authenticated package metadata")
        indexed.add(filename)
    if indexed != set(selected):
        raise ValueError("The repository index does not cover every planned DEB")
    return {"target_base": base, "package_count": len(selected), "roots": manifest["roots"], "repository_sha256": indexes}
