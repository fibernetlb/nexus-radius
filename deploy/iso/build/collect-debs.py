#!/usr/bin/env python3
"""Build a SHA256-verified, offline Noble amd64 APT repository.

Only cache/output directories are written. On Linux an isolated APT resolver
uses the exact ISO target's dpkg status (or an empty status for candidate-only
plans), authenticated lists, no host configuration, and --print-uris; it never
installs or downloads anything itself. Release media requires --target-status.
Windows can prepare a dependency candidate closure; validate that repository
with isolated APT on Linux before releasing installation media.

Trust root: Ubuntu's published archive-key fingerprint, not a downloaded hash.
https://wiki.ubuntu.com/SecurityTeam/FAQ#GPG_Keys_used_by_Ubuntu
HTTPS -> pinned GPG signature -> Packages SHA256 -> each .deb SHA256 and size.
Recommends/Suggests are intentionally excluded: installation must use
--no-install-recommends and only this local file repository.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from functools import cmp_to_key
import gzip
import hashlib
import json
import lzma
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import shutil
import subprocess
import sys
from urllib.parse import quote, unquote, urlparse

ARCHIVE_FINGERPRINT = "F6ECB3762474EDA9D21B7022871920D1991BC93C"
ARCHIVE_KEY_URL = "https://archive.ubuntu.com/ubuntu/project/ubuntu-archive-keyring.gpg"
ROOTS = ["freeradius", "freeradius-rest", "freeradius-utils", "ca-certificates",
         "openssl", "xz-utils", "iproute2", "python3"]
SUITES = [("noble", "https://archive.ubuntu.com/ubuntu"),
          ("noble-updates", "https://archive.ubuntu.com/ubuntu"),
          ("noble-security", "https://security.ubuntu.com/ubuntu")]
COMPONENTS = ("main", "universe")


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def atomic_json(path, value):
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def run(command, **kwargs):
    result = subprocess.run([str(x) for x in command], capture_output=True, **kwargs)
    if result.returncode:
        detail = result.stderr.decode(errors="replace") if isinstance(result.stderr, bytes) else result.stderr
        raise RuntimeError(f"Command failed ({command[0]}): {detail[-2000:]}")
    return result


NODE_FETCH = r"""
const fs = require('node:fs');
const {Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
(async()=>{
 const [url,path] = process.argv.slice(1);
 const r=await fetch(url,{signal:AbortSignal.timeout(180000),headers:{'User-Agent':'Nexus-RADIUS-ISO-Builder'}});
 if(!r.ok || !r.url.startsWith('https://'))throw Error('HTTPS download failed: '+r.status);
 await pipeline(Readable.fromWeb(r.body),fs.createWriteStream(path));
})().catch(e=>{console.error(e.message);process.exit(1)});
"""


class Fetcher:
    def __init__(self, transport):
        self.transport = transport

    def get(self, url, target, size=None, sha256=None, refresh=False):
        if urlparse(url).scheme != "https":
            raise ValueError("Only verified HTTPS downloads are allowed")
        target.parent.mkdir(parents=True, exist_ok=True)
        if not refresh and target.exists() and (size is None or target.stat().st_size == size):
            if sha256 and digest(target) == sha256:
                return target
        temporary = target.with_name(target.name + ".download")
        last_error = None
        for attempt in range(3):
            try:
                if self.transport == "node":
                    run(["node", "-e", NODE_FETCH, url, temporary], timeout=195)
                else:
                    curl = shutil.which("curl.exe" if os.name == "nt" else "curl")
                    if not curl:
                        raise RuntimeError("curl is required (or use --transport node)")
                    run([curl, "--proto", "=https", "--proto-redir", "=https", "--fail",
                         "--location", "--silent", "--show-error", "--connect-timeout", "20",
                         "--max-time", "180", "--output", temporary, url], timeout=195)
                if size is not None and temporary.stat().st_size != size:
                    raise RuntimeError(f"Size mismatch for {url}")
                if sha256 and digest(temporary) != sha256:
                    raise RuntimeError(f"SHA256 mismatch for {url}")
                temporary.replace(target)
                return target
            except (RuntimeError, subprocess.TimeoutExpired) as error:
                last_error = error
                print(f"Retry {attempt + 1}/3: {url}: {error}", file=sys.stderr, flush=True)
        raise RuntimeError(f"Unable to authenticate/download {url}: {last_error}")


def deb822(text):
    """Yield control paragraphs; preserve multiline values for local Packages."""
    fields, current = {}, None
    for line in text.splitlines() + [""]:
        if not line:
            if fields:
                yield fields
                fields, current = {}, None
        elif line[0].isspace():
            if current is None:
                raise ValueError("Malformed continuation in package metadata")
            fields[current] += "\n" + line
        else:
            key, sep, value = line.partition(":")
            if not sep or key in fields:
                raise ValueError("Malformed or duplicate metadata field")
            fields[key], current = value.lstrip(), key


def version_compare(a, b):
    """Debian policy 5.6.12: epoch, upstream, revision; tilde sorts first."""
    def parts(value):
        epoch, sep, rest = value.partition(":")
        if not sep:
            epoch, rest = "0", value
        upstream, dash, revision = rest.rpartition("-")
        return int(epoch), upstream if dash else rest, revision if dash else "0"

    def piece(x, y):
        def order(c):
            if c == "~":
                return -1
            if not c:
                return 0
            return ord(c) if c.isascii() and c.isalpha() else ord(c) + 256
        while x or y:
            while (x and not x[0].isdigit()) or (y and not y[0].isdigit()):
                xc = x[0] if x and not x[0].isdigit() else ""
                yc = y[0] if y and not y[0].isdigit() else ""
                if order(xc) != order(yc):
                    return -1 if order(xc) < order(yc) else 1
                x, y = x[bool(xc):], y[bool(yc):]
            mx, my = re.match(r"\d*", x)[0], re.match(r"\d*", y)[0]
            nx, ny = mx.lstrip("0"), my.lstrip("0")
            if len(nx) != len(ny):
                return -1 if len(nx) < len(ny) else 1
            if nx != ny:
                return -1 if nx < ny else 1
            x, y = x[len(mx):], y[len(my):]
        return 0

    ae, au, ar = parts(a)
    be, bu, br = parts(b)
    return ((ae > be) - (ae < be)) or piece(au, bu) or piece(ar, br)


def satisfies(version, relation, expected):
    if relation is None:
        return True
    if version is None:
        return False  # unversioned Provides cannot satisfy a versioned dependency
    result = version_compare(version, expected)
    return {"<<": result < 0, "<=": result <= 0, "=": result == 0,
            ">=": result >= 0, ">>": result > 0}[relation]


DEP = re.compile(r"^([a-z0-9][a-z0-9+.-]*)(?::([a-z0-9-]+))?\s*(?:\((<<|<=|=|>=|>>)\s*([^()\s]+)\))?\s*(?:\[([^]]+)\])?\s*$")


def dependency(text):
    match = DEP.fullmatch(" ".join(text.split()))
    if not match:
        raise ValueError(f"Unsupported binary dependency syntax: {text}")
    name, qualifier, relation, version, restriction = match.groups()
    if qualifier not in (None, "any", "native", "amd64"):
        raise ValueError(f"Foreign architecture dependency is unsupported: {text}")
    if restriction:
        items = restriction.split()
        positives = [x for x in items if not x.startswith("!")]
        if "!amd64" in items or (positives and "amd64" not in positives and "linux-any" not in positives and "any-amd64" not in positives):
            return None
    return name, relation, version


def verified_keyring(fetcher, cache):
    home = cache / "gnupg"
    home.mkdir(exist_ok=True)
    if os.name != "nt":
        home.chmod(0o700)
    downloaded = fetcher.get(ARCHIVE_KEY_URL, cache / "ubuntu-archive-keyring.gpg", refresh=True)
    shown = run(["gpg", "--batch", "--homedir", home, "--with-colons", "--show-keys", downloaded], text=True).stdout
    fingerprints = [line.split(":")[9] for line in shown.splitlines() if line.startswith("fpr:")]
    if ARCHIVE_FINGERPRINT not in fingerprints:
        raise RuntimeError("Official keyring lacks the pinned Ubuntu archive key")
    exported = run(["gpg", "--batch", "--homedir", home, "--no-default-keyring", "--keyring",
                    downloaded, "--export", ARCHIVE_FINGERPRINT]).stdout
    if not exported:
        raise RuntimeError("Unable to isolate the pinned Ubuntu signing key")
    keyring = cache / "ubuntu-archive-pinned.gpg"
    keyring.write_bytes(exported)
    return keyring, home


def verify_release(path, keyring, home):
    checked = run(["gpgv", "--homedir", home, "--keyring", keyring, "--status-fd", "1", path], text=True)
    valid = [line.split() for line in checked.stdout.splitlines() if line.startswith("[GNUPG:] VALIDSIG ")]
    if not any(ARCHIVE_FINGERPRINT in row[2:] for row in valid):
        raise RuntimeError(f"InRelease is not signed by the pinned archive key: {path}")
    armored = path.read_text(encoding="utf-8")
    body = armored.split("\n\n", 1)[1].split("-----BEGIN PGP SIGNATURE-----", 1)[0]
    body = "\n".join(line[2:] if line.startswith("- ") else line for line in body.splitlines())
    release = next(deb822(body))
    now = datetime.now(timezone.utc)
    if parsedate_to_datetime(release["Date"]) > now + timedelta(minutes=15):
        raise RuntimeError("Release metadata is dated in the future; check the build clock")
    if "Valid-Until" in release and parsedate_to_datetime(release["Valid-Until"]) < now:
        raise RuntimeError("Release metadata has expired")
    hashes = {}
    for line in release["SHA256"].splitlines():
        if line.strip():
            sha, size, name = line.split()
            hashes[name] = (int(size), sha)
    return release, hashes


def collect_indexes(fetcher, cache, keyring, home):
    records, provenance, apt_lists = [], [], []
    for suite, base in SUITES:
        release_path = fetcher.get(f"{base}/dists/{suite}/InRelease", cache / f"{suite}-InRelease", refresh=True)
        release, hashes = verify_release(release_path, keyring, home)
        if release.get("Codename") != "noble" or release.get("Suite") != suite:
            raise RuntimeError(f"Unexpected signed distribution identity for {suite}")
        prefix = base.split("://", 1)[1].replace("/", "_") + f"_dists_{suite}"
        apt_lists.append((release_path, prefix + "_InRelease"))
        for component in COMPONENTS:
            relative = f"{component}/binary-amd64/Packages.xz"
            size, sha = hashes[relative]
            archive = cache / f"{suite}-{component}-amd64-Packages.xz"
            # by-hash prevents a mirror update between Release and Packages requests.
            index_url = f"{base}/dists/{suite}/{component}/binary-amd64/by-hash/SHA256/{sha}"
            fetcher.get(index_url, archive, size, sha)
            plain = archive.with_suffix("")
            with lzma.open(archive, "rb") as source, plain.open("wb") as output:
                shutil.copyfileobj(source, output)
            apt_lists.append((plain, prefix + f"_{component}_binary-amd64_Packages"))
            count = 0
            for fields in deb822(plain.read_text(encoding="utf-8")):
                if fields.get("Architecture") not in ("amd64", "all"):
                    continue
                path = PurePosixPath(fields["Filename"])
                if path.is_absolute() or ".." in path.parts or path.parts[0] != "pool":
                    raise ValueError("Unsafe package path in signed metadata")
                if not re.fullmatch(r"[a-f0-9]{64}", fields.get("SHA256", "")):
                    raise ValueError("Missing package SHA256")
                fields["_base"], fields["_suite"], fields["_component"] = base, suite, component
                records.append(fields)
                count += 1
            provenance.append({"suite": suite, "component": component, "base": base,
                               "inrelease_sha256": digest(release_path), "release_date": release["Date"],
                               "packages_sha256": sha, "packages_size": size, "records": count})
            print(f"Authenticated {suite}/{component}: {count} packages", flush=True)
    return records, provenance, apt_lists


def key(record):
    return record["Package"], record["Version"], record["Architecture"]


def candidate_closure(records, roots):
    """Dependency candidate closure; Linux APT remains the release authority."""
    names, providers = {}, {}
    ordered = sorted(records, key=cmp_to_key(lambda a, b: -version_compare(a["Version"], b["Version"])))
    for record in ordered:
        names.setdefault(record["Package"], []).append(record)
        for item in record.get("Provides", "").split(","):
            if item.strip():
                name, relation, version = dependency(item)
                if relation not in (None, "="):
                    raise ValueError("Invalid versioned Provides")
                providers.setdefault(name, []).append((record, version))
    selected, decisions, pending = {}, [], [(None, name) for name in roots]
    while pending:
        parent, group = pending.pop(0)
        choices = []
        for alternative in group.split("|"):
            dep = dependency(alternative)
            if dep is None:
                continue
            name, relation, version = dep
            direct = [r for r in names.get(name, []) if satisfies(r["Version"], relation, version)]
            virtual = [r for r, provided_version in providers.get(name, []) if satisfies(provided_version, relation, version)]
            choices.extend(direct[:1] or virtual[:1])
            if choices:
                break
        if not choices:
            # A group restricted exclusively to other architectures is irrelevant.
            if all(dependency(x) is None for x in group.split("|")):
                continue
            raise RuntimeError(f"Unresolved dependency {group} (required by {parent or 'root'})")
        chosen = choices[0]
        decisions.append({"parent": parent, "dependency": group, "selected": list(key(chosen))})
        if key(chosen) in selected:
            continue
        selected[key(chosen)] = chosen
        for field in ("Pre-Depends", "Depends"):
            pending.extend((chosen["Package"], dep.strip()) for dep in chosen.get(field, "").replace("\n", " ").split(",") if dep.strip())
    return list(selected.values()), decisions


def target_status(path):
    """Read the captured ISO target, never the build host's package state."""
    if path is None:
        return b"", {}, None
    path = path.resolve(strict=True)
    if not path.is_file() or path.stat().st_size > 32 * 1024 * 1024:
        raise ValueError("A regular captured target dpkg status file is required")
    data = path.read_bytes()
    installed = {}
    for fields in deb822(data.decode("utf-8")):
        if fields.get("Status") != "install ok installed":
            continue
        name = fields.get("Package", "")
        if not re.fullmatch(r"[a-z0-9][a-z0-9+.-]*", name) or not fields.get("Version") or fields.get("Architecture") not in ("amd64", "all") or name in installed:
            raise ValueError("Captured target status has an invalid or foreign installed package")
        installed[name] = fields
    if not all(name in installed for name in ("dpkg", "systemd", "libsystemd0")):
        raise ValueError("Capture the complete installed Ubuntu ISO target dpkg status")
    return data, installed, {"dpkg_status_sha256": hashlib.sha256(data).hexdigest(),
                             "installed_package_count": len(installed)}


def apt_closure(cache, keyring, apt_lists, records, roots, status_data=b"", installed=None):
    """Run real APT against authenticated lists and the captured ISO target."""
    apt = cache / "apt-isolated"
    for name in ("state/lists/partial", "cache/archives/partial", "log"):
        (apt / name).mkdir(parents=True, exist_ok=True)
    status = apt / "state/status"
    status.write_bytes(status_data)
    for source, name in apt_lists:
        shutil.copyfile(source, apt / "state/lists" / name)
    sources = apt / "sources.list"
    sources.write_text("".join(f"deb [arch=amd64 signed-by={keyring}] {base} {suite} main universe\n" for suite, base in SUITES))
    options = {
        "Dir::Etc::main": "/dev/null", "Dir::Etc::parts": "-",
        "Dir::Etc::sourcelist": sources, "Dir::Etc::sourceparts": "-",
        "Dir::Etc::preferences": "/dev/null", "Dir::Etc::preferencesparts": "-",
        "Dir::State": apt / "state", "Dir::State::status": status,
        "Dir::State::lists": apt / "state/lists", "Dir::Cache": apt / "cache",
        "Dir::Cache::archives": apt / "cache/archives", "Dir::Log": apt / "log",
        "APT::Architecture": "amd64", "APT::Architectures::": "amd64",
        "APT::Install-Recommends": "false", "APT::Install-Suggests": "false",
        "Debug::NoLocking": "true", "Acquire::Languages": "none",
    }
    command = ["apt-get"]
    for name, value in options.items():
        command.extend(["-o", f"{name}={value}"])
    command.extend(["--assume-yes", "--no-remove", "--no-upgrade", "--download-only", "--print-uris", "install", *roots])
    # APT reads APT_CONFIG before its normal apt.conf.d/main configuration.
    # Set the isolation directories there as well as on the command line so
    # host hook definitions are never loaded, even on a customized build host.
    config = apt / "apt.conf"
    config.write_text('Dir::Etc::parts "-";\nDir::Etc::main "/dev/null";\n')
    environment = os.environ.copy()
    environment["APT_CONFIG"] = str(config)
    output = run(command, text=True, env=environment).stdout
    (apt / "solver-output.txt").write_text(output)
    by_filename = {}
    for record in records:
        by_filename.setdefault(record["Filename"], []).append(record)
    selected = {}
    for line in output.splitlines():
        if not line.startswith("'"):
            continue
        url, _filename, size, *_rest = shlex.split(line)
        relative = unquote(urlparse(url).path).split("/ubuntu/", 1)[-1]
        matches = [r for r in by_filename.get(relative, []) if int(r["Size"]) == int(size)]
        if not matches:
            raise RuntimeError(f"APT selected an unauthenticated package: {url}")
        # Duplicate pocket records must describe identical bytes.
        if len({r["SHA256"] for r in matches}) != 1:
            raise RuntimeError(f"Inconsistent authenticated package records: {relative}")
        selected[key(matches[0])] = matches[0]
    installed = installed or {}
    if any(root not in installed and not any(r["Package"] == root for r in selected.values()) for root in roots):
        raise RuntimeError("Isolated APT did not satisfy every required root package")
    return list(selected.values()), [{"solver": "isolated apt-get", "output": str(apt / "solver-output.txt")}]


def build_repository(fetcher, output, selected, workers):
    output.mkdir(parents=True, exist_ok=True)
    local_names = {}
    for record in selected:
        name = PurePosixPath(record["Filename"]).name
        if name in local_names and local_names[name] != record["SHA256"]:
            raise RuntimeError(f"Two different packages share a local filename: {name}")
        local_names[name] = record["SHA256"]
    # A new base-aware plan must not inherit unselected DEBs from an older plan.
    for path in output.glob("*.deb"):
        if path.is_symlink() or not path.is_file():
            raise ValueError("Unexpected nonregular package in output repository")
        if path.name not in local_names:
            path.unlink()
    def fetch(record):
        name = PurePosixPath(record["Filename"]).name
        target = output / name
        fetcher.get(f"{record['_base']}/{quote(record['Filename'], safe='/+')}" , target,
                    int(record["Size"]), record["SHA256"])
        print(f"Verified {name}", flush=True)
        return name
    with ThreadPoolExecutor(max_workers=workers) as executor:
        for future in as_completed([executor.submit(fetch, record) for record in selected]):
            future.result()
    paragraphs = []
    for record in sorted(selected, key=lambda r: key(r)):
        fields = {name: value for name, value in record.items() if not name.startswith("_")}
        fields["Filename"] = "./" + PurePosixPath(record["Filename"]).name
        paragraphs.append("\n".join(f"{name}: {value}" for name, value in fields.items()))
    content = ("\n\n".join(paragraphs) + "\n\n").encode("utf-8")
    (output / "Packages").write_bytes(content)
    with (output / "Packages.gz").open("wb") as destination:
        with gzip.GzipFile(fileobj=destination, mode="wb", mtime=0) as compressed:
            compressed.write(content)


def main():
    source = Path(__file__).resolve()
    project = next((path for path in source.parents if path.name == "accel-radius"), None)
    workspace = project.parent.parent if project else Path.cwd()
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cache", type=Path, default=workspace / "work/iso/cache/debs")
    parser.add_argument("--output", type=Path, default=workspace / "work/iso/stage/nexus/debs")
    parser.add_argument("--packages", nargs="+", default=ROOTS)
    parser.add_argument("--solver", choices=("auto", "apt", "python"), default="auto")
    parser.add_argument("--target-status", type=Path, help="Complete /target/var/lib/dpkg/status captured from this exact offline Ubuntu installation")
    parser.add_argument("--transport", choices=("curl", "node"), default="node" if os.name == "nt" else "curl")
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--plan-only", action="store_true", help="Authenticate metadata and write the resolved plan without downloading .debs")
    args = parser.parse_args()
    if not 1 <= args.workers <= 16:
        parser.error("--workers must be between 1 and 16")
    status_data, installed, base = target_status(args.target_status)
    if args.target_status and (args.solver == "python" or os.name == "nt" or not shutil.which("apt-get")):
        parser.error("--target-status requires the real Linux APT solver; Python candidate resolution cannot validate an installed base")
    args.cache, args.output = args.cache.resolve(), args.output.resolve()
    args.cache.mkdir(parents=True, exist_ok=True)
    args.output.mkdir(parents=True, exist_ok=True)
    fetcher = Fetcher(args.transport)
    keyring, home = verified_keyring(fetcher, args.cache)
    records, indexes, apt_lists = collect_indexes(fetcher, args.cache, keyring, home)
    solver = args.solver
    if solver == "auto":
        solver = "apt" if os.name != "nt" and shutil.which("apt-get") else "python"
    if solver == "apt":
        selected, decisions = apt_closure(args.cache, keyring, apt_lists, records, args.packages, status_data, installed)
    else:
        selected, decisions = candidate_closure(records, args.packages)
    packages = [{name: record[name] for name in ("Package", "Version", "Architecture", "Filename", "Size", "SHA256")}
                for record in sorted(selected, key=key)]
    total = sum(int(record["Size"]) for record in selected)
    manifest = {"format": 1, "created_at": datetime.now(timezone.utc).isoformat(),
                "archive_signing_fingerprint": ARCHIVE_FINGERPRINT, "roots": args.packages,
                "architecture": "amd64", "components": list(COMPONENTS), "indexes": indexes,
                "solver": solver, "apt_resolved": solver == "apt", "offline_vm_validated": False,
                "target_base": base, "preserve_installed_roots": True, "allow_removals": False,
                "recommends": False, "total_bytes": total, "packages": packages, "decisions": decisions,
                "notice": "Release media requires a captured exact ISO target status and Linux APT resolution. The base status hash records provenance; final offline VM installation remains mandatory."}
    atomic_json(args.cache / "debs-plan.json", manifest)
    print(f"Resolved {len(selected)} packages, {total / 1024**2:.1f} MiB, solver={solver}", flush=True)
    if not args.plan_only:
        build_repository(fetcher, args.output, selected, args.workers)
        manifest["repository_sha256"] = {name: digest(args.output / name) for name in ("Packages", "Packages.gz")}
        atomic_json(args.output / "manifest.json", manifest)
        print(f"Ready: {args.output} (APT source: deb [trusted=yes] file:/path/to/debs ./)", flush=True)
    elif solver == "python":
        print("Candidate plan only: rerun with --solver apt on Linux before releasing media.", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"collect-debs: {error}", file=sys.stderr)
        sys.exit(1)
