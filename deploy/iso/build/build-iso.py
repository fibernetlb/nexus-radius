#!/usr/bin/env python3
"""Remaster verified Ubuntu 24.04.5 media with the Nexus offline payload.

Run on Linux with xorriso. This script never installs host packages, mounts a
filesystem, modifies a physical disk, or overwrites the base/output ISO. The
production installer always asks for network, storage, identity and SSH choices.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import subprocess
import sys
import tempfile
from repository import verify_repository

BASE_SHA256 = "97f3d7ffb032c3eb3b23d2c8be9cc76e60c2c1f2c0146ba5ba9fe01cafae0fd8"
BASE_NAME = "ubuntu-24.04.5-live-server-amd64.iso"
REQUIRED = ("app.tar.gz", "node.tar.xz", "install-offline.sh", "appliance-setup.mjs",
            "nexus-appliance-setup.service", "debs/Packages", "debs/Packages.gz", "debs/manifest.json")
UPDATE_REPOSITORY = "fibernetlb/nexus-radius"


def file_hash(path, algorithm="sha256"):
    h = hashlib.new(algorithm)
    with path.open("rb") as source:
        for block in iter(lambda: source.read(8 * 1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def invoke(executable, *arguments):
    result = subprocess.run([str(executable), *map(str, arguments)], capture_output=True, text=True)
    combined = result.stdout + result.stderr
    if result.returncode:
        raise RuntimeError(f"xorriso failed ({result.returncode}):\n{combined[-12000:]}")
    return combined


def report_boot(executable, iso):
    return invoke(executable, "-indev", iso, "-report_el_torito", "plain", "-report_system_area", "plain", "-end")


def boot_platforms(report):
    return set(re.findall(r"El Torito boot img\s*:\s*\d+\s+(BIOS|UEFI)\s", report))


def hybrid_structures(report):
    summary = re.search(r"System area summary\s*:\s*([^\r\n]+)", report)
    return set(re.findall(r"\b(?:MBR|GPT|APM)\b", summary[1])) if summary else set()


def efi_extents(iso, report):
    """Hash the firmware load extent reported by xorriso (512-byte sectors)."""
    results = []
    pattern = r"El Torito boot img\s*:\s*(\d+)\s+UEFI\s+\S+\s+\S+\s+\S+\s+\S+\s+(\d+)\s+(\d+)"
    with iso.open("rb") as source:
        for index, sectors, lba in re.findall(pattern, report):
            length = int(sectors) * 512
            if not length:
                continue
            source.seek(int(lba) * 2048)
            remaining, h = length, hashlib.sha256()
            while remaining:
                block = source.read(min(remaining, 1024 * 1024))
                if not block:
                    raise RuntimeError("Truncated EFI load extent")
                h.update(block)
                remaining -= len(block)
            results.append({"image": int(index), "bytes": length, "sha256": h.hexdigest()})
    return results


def production_autoinstall():
    apt_sources = """Types: deb
URIs: https://archive.ubuntu.com/ubuntu
Suites: noble noble-updates noble-backports
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: https://security.ubuntu.com/ubuntu
Suites: noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
"""
    restore = ("set -eu; mkdir -p /etc/apt/sources.list.d; "
               "printf '%s' " + shlex.quote(apt_sources) + " > /etc/apt/sources.list.d/ubuntu.sources; "
               ": > /etc/apt/sources.list")
    commands = [
        ["mkdir", "-p", "/target/opt/nexus-install"],
        ["cp", "-a", "/cdrom/nexus/.", "/target/opt/nexus-install/"],
        ["curtin", "in-target", "--target=/target", "--", "bash", "/opt/nexus-install/install-offline.sh", "/opt/nexus-install"],
        ["curtin", "in-target", "--target=/target", "--", "sh", "-c",
         "set -eu; install -o root -g root -m 0600 /opt/nexus-install/update.json /etc/accel-radius/update.json; systemctl --root=/ enable nexus-radius-update.timer"],
        ["curtin", "in-target", "--target=/target", "--", "sh", "-c", restore],
    ]
    # No identity, storage layout, disk match, credentials, or network addresses
    # are supplied. The four listed controllers must remain interactive.
    text = """# Nexus RADIUS offline installer: disk/account/network choices are interactive.
autoinstall:
  version: 1
  interactive-sections:
    - network
    - storage
    - identity
    - ssh
  source:
    id: ubuntu-server
    search_drivers: false
  refresh-installer:
    update: false
  drivers:
    install: false
  apt:
    geoip: false
    mirror-selection:
      primary:
        - arches: [amd64]
          uri: http://127.0.0.1:9/ubuntu
    security:
      - arches: [amd64]
        uri: http://127.0.0.1:9/ubuntu
    fallback: offline-install
  late-commands:
"""
    return text + "".join("    - " + json.dumps(command) + "\n" for command in commands)


def patch_grub(text):
    count = 0
    lines = []
    for line in text.splitlines():
        if line.strip() == "grub_platform":
            continue
        if re.match(r"^\s*linux(?:efi)?\s", line) and "/casper/" in line:
            if not re.search(r"(?:^|\s)autoinstall(?:\s|$)", line):
                marker = re.search(r"\s---(?:\s|$)", line)
                if marker:
                    line = line[:marker.start()] + " autoinstall" + line[marker.start():]
                else:
                    line += " autoinstall"
            count += 1
        if re.match(r"^\s*menuentry\s", line) and ("Ubuntu Server" in line or "Install Ubuntu" in line):
            line = line.replace("Try or Install Ubuntu Server", "Nexus RADIUS offline installer")
            line = line.replace("Install Ubuntu Server", "Nexus RADIUS offline installer")
            line = line.replace("Ubuntu Server (safe graphics)", "Nexus RADIUS offline installer (safe graphics)")
        lines.append(line)
    if not count:
        raise RuntimeError("No /casper/ Linux boot command found in the original GRUB file")
    return "\n".join(lines) + "\n", count


def payload_files(payload):
    files = []
    for path in payload.rglob("*"):
        if path.is_symlink():
            raise RuntimeError(f"Payload symlinks are not permitted: {path}")
        if path.is_file():
            relative = path.relative_to(payload).as_posix()
            if not re.fullmatch(r"[A-Za-z0-9_./+:%~-]+", relative):
                raise RuntimeError(f"Payload path cannot be safely verified by the offline installer: {relative}")
            if relative != "SHA256SUMS":
                files.append((relative, path))
    return sorted(files)


def prepare_payload(payload, built_at):
    for name in REQUIRED:
        if not (payload / name).is_file() or (payload / name).is_symlink():
            raise RuntimeError(f"Required regular payload file is missing: {name}")
    repository = verify_repository(payload / "debs")
    provenance = {
        "schema": 1, "built_at": built_at, "base_iso": BASE_NAME,
        "base_iso_sha256": BASE_SHA256, "builder_sha256": file_hash(Path(__file__).resolve()),
        "payload_archives": {name: file_hash(payload / name) for name in ("app.tar.gz", "node.tar.xz")},
        "offline_repository": repository,
        "update_repository": UPDATE_REPOSITORY, "update_mode": "check",
        "installation": "offline; interactive network/storage/identity/ssh",
        "offline_vm_validation": "pending; see separately published build report",
    }
    (payload / "BUILD-PROVENANCE.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    (payload / "update.json").write_text(json.dumps({"schema": 1, "repository": UPDATE_REPOSITORY, "mode": "check"}, indent=2) + "\n", encoding="utf-8")
    files = payload_files(payload)
    hashes = {relative: file_hash(path) for relative, path in files}
    (payload / "SHA256SUMS").write_text("".join(f"{sha}  {name}\n" for name, sha in hashes.items()), encoding="utf-8")
    return hashes, files + [("SHA256SUMS", payload / "SHA256SUMS")]


def md5_manifest(original, changed):
    entries = {}
    for line in original.splitlines():
        if not line.strip():
            continue
        match = re.fullmatch(r"([a-fA-F0-9]{32})\s+\*?(.+)", line)
        if not match:
            raise RuntimeError("Unexpected original md5sum.txt format")
        sha, name = match.groups()
        name = name.removeprefix("./")
        if PurePosixPath(name).is_absolute() or ".." in PurePosixPath(name).parts:
            raise RuntimeError("Unsafe path in original ISO checksum manifest")
        if name != "md5sum.txt":
            entries[name] = sha.lower()
    for name, source in changed.items():
        if name != "md5sum.txt":
            entries[name.removeprefix("/")] = file_hash(source, "md5")
    return "".join(f"{sha}  ./{name}\n" for name, sha in sorted(entries.items()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-iso", type=Path, required=True)
    parser.add_argument("--payload", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--xorriso", default="xorriso")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    base, payload, output = (path.resolve() for path in (args.base_iso, args.payload, args.output))
    report_path = (args.report or output.with_name(output.name + ".build-report.json")).resolve()
    partial = output.with_name(output.name + ".building")
    if not base.is_file() or not payload.is_dir():
        parser.error("--base-iso must be an existing file and --payload an existing directory")
    if output == base or report_path == base or base.is_relative_to(payload) or output.is_relative_to(payload) or report_path.is_relative_to(payload):
        parser.error("Output/report must be outside the payload and must not replace the base ISO")
    if any(path.exists() for path in (output, partial, report_path)):
        parser.error("Output, temporary output, and report paths must not already exist")
    if report_path == output or report_path == partial:
        parser.error("ISO output and build report must use different paths")
    output.parent.mkdir(parents=True, exist_ok=True)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    print("Verifying original Ubuntu ISO SHA256...", flush=True)
    if file_hash(base) != BASE_SHA256:
        raise RuntimeError("Base ISO is not the pinned official Ubuntu 24.04.5 live-server amd64 image")
    built_at = datetime.now(timezone.utc).isoformat()
    input_boot = report_boot(args.xorriso, base)
    if not {"BIOS", "UEFI"}.issubset(boot_platforms(input_boot)):
        raise RuntimeError("The base ISO does not expose both BIOS and UEFI boot entries")
    input_efi = efi_extents(base, input_boot)
    if not input_efi:
        raise RuntimeError("Cannot identify the original EFI firmware load extent")
    hashes, files = prepare_payload(payload, built_at)
    payload_manifest_sha256 = file_hash(payload / "SHA256SUMS")
    with tempfile.TemporaryDirectory(prefix="nexus-iso-build-", dir=output.parent) as work_name:
        work = Path(work_name)
        changed = {}
        counts = {}
        for name in ("boot/grub/grub.cfg", "boot/grub/loopback.cfg", "md5sum.txt"):
            target = work / name
            target.parent.mkdir(parents=True, exist_ok=True)
            invoke(args.xorriso, "-osirrox", "on", "-indev", base, "-extract", "/" + name, target, "-end")
            if name != "md5sum.txt":
                text, counts[name] = patch_grub(target.read_text(encoding="utf-8"))
                target.write_text(text, encoding="utf-8")
                changed[name] = target
        config = work / "autoinstall.yaml"
        config.write_text(production_autoinstall(), encoding="utf-8")
        changed["autoinstall.yaml"] = config
        changed.update({"nexus/" + relative: path for relative, path in files})
        checksums = work / "md5sum.txt"
        checksums.write_text(md5_manifest(checksums.read_text(encoding="utf-8"), changed), encoding="utf-8")
        command = ["-indev", base, "-outdev", partial,
                   "-map", payload, "/nexus",
                   "-map", config, "/autoinstall.yaml",
                   "-map", changed["boot/grub/grub.cfg"], "/boot/grub/grub.cfg",
                   "-map", changed["boot/grub/loopback.cfg"], "/boot/grub/loopback.cfg",
                   "-map", checksums, "/md5sum.txt",
                   "-boot_image", "any", "replay", "-commit", "-end"]
        print("Writing hybrid BIOS/UEFI ISO with original boot-image replay...", flush=True)
        build_log = invoke(args.xorriso, *command)
        output_boot = report_boot(args.xorriso, partial)
        if boot_platforms(output_boot) != boot_platforms(input_boot):
            raise RuntimeError("Boot platform entries changed while remastering")
        if not hybrid_structures(input_boot).issubset(hybrid_structures(output_boot)):
            raise RuntimeError("Original hybrid partition structures were not retained")
        output_efi = efi_extents(partial, output_boot)
        if input_efi and input_efi != output_efi:
            raise RuntimeError("EFI firmware load-image bytes changed while remastering")
        # Extract the small generated config to ensure it is present verbatim.
        verified_config = work / "autoinstall.verified.yaml"
        invoke(args.xorriso, "-osirrox", "on", "-indev", partial, "-extract", "/autoinstall.yaml", verified_config, "-end")
        if verified_config.read_bytes() != config.read_bytes():
            raise RuntimeError("The remastered root autoinstall.yaml did not round-trip")
        if any(file_hash(payload / name) != expected for name, expected in hashes.items()) or file_hash(payload / "SHA256SUMS") != payload_manifest_sha256:
            raise RuntimeError("The staged payload changed while the ISO was being written")
        report = {
            "schema": 1, "built_at": built_at,
            "base_iso": str(base), "base_iso_sha256": BASE_SHA256,
            "output_iso": str(output), "output_bytes": partial.stat().st_size,
            "output_sha256": file_hash(partial), "payload_sha256": hashes,
            "payload_manifest_sha256": payload_manifest_sha256,
            "grub_linux_lines_patched": counts,
            "boot_platforms": sorted(boot_platforms(output_boot)),
            "input_boot_report": input_boot, "output_boot_report": output_boot,
            "input_efi_load_extents": input_efi, "output_efi_load_extents": output_efi,
            "boot_replay": "xorriso -boot_image any replay after all file mappings",
            "original_tree": "Only /nexus, root autoinstall.yaml, the two GRUB configs and md5sum.txt were mapped; original EFI images and squashfs files were retained by xorriso.",
            "build_log": build_log, "offline_vm_validation": "pending",
            "secure_boot_validation": "pending",
        }
        partial.replace(output)
        report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"Created {output}\nSHA256 {report['output_sha256']}\nReport {report_path}", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"build-iso: {error}", file=sys.stderr)
        sys.exit(1)
