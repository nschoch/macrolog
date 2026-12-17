#!/usr/bin/env python3
"""Simulate deploy/release.sh's remote block without touching a real host.

The release script must update code in place. It must never move the
deployment directory, because data/ lives inside it. This test runs the
remote block against a temporary app directory with a fake systemctl and
checks both the success path and the rollback path.
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "deploy", "release.sh")
RELEASE_TAR = "/tmp/macrolog-release.tar.gz"
RELEASE_BUILD = "/tmp/macrolog-release-build.json"
RELEASE_NEW = "/tmp/macrolog-new"
RELEASE_UNPACK = "/tmp/macrolog-unpack"

PASS, FAIL = [], []


def check(name, ok, detail=""):
    (PASS if ok else FAIL).append(name)
    print(("  ok   " if ok else "  FAIL ") + name
          + (f" - {detail}" if detail and not ok else ""))


def write(path, content):
    with open(path, "w") as fh:
        fh.write(content)


def main():
    for path in (RELEASE_TAR, RELEASE_BUILD, RELEASE_NEW, RELEASE_UNPACK):
        if os.path.exists(path):
            print(f"refusing to run: {path} already exists")
            return 2
    if not shutil.which("rsync"):
        print("refusing to run: rsync is not installed")
        return 2

    text = open(SCRIPT).read()
    start = text.index("<<REMOTE\n") + len("<<REMOTE\n")
    end = text.index("\nREMOTE\n", start)
    block = text[start:end].replace("\\$", "$")

    base = tempfile.mkdtemp(prefix="ml-release-test-")
    app = os.path.join(base, "app")
    src = os.path.join(base, "src", "macrolog-vtest")
    bin_dir = os.path.join(base, "bin")
    for path in (
        os.path.join(app, "data"), os.path.join(app, "static"),
        os.path.join(app, ".venv"), os.path.join(app, "tls"),
        os.path.join(src, "data"), os.path.join(src, "static"),
        os.path.join(src, ".venv"), os.path.join(src, "tls"), bin_dir,
    ):
        os.makedirs(path)

    def reset_old():
        write(os.path.join(app, "server.py"), "OLD SERVER\n")
        write(os.path.join(app, "static/app.js"), "OLD JS\n")
        write(os.path.join(app, "data/important.txt"), "DATA\n")
        write(os.path.join(app, ".env"), "SECRET=1\n")
        write(os.path.join(app, ".venv/pyvenv.cfg"), "VENV\n")
        write(os.path.join(app, "tls/cert.pem"), "TLS\n")
        write(os.path.join(app, "BUILD.json"), '{"version":"old"}\n')
        write(os.path.join(app, "old-only.txt"), "old\n")
        new_only = os.path.join(app, "new-only.txt")
        if os.path.exists(new_only):
            os.remove(new_only)

    reset_old()
    write(os.path.join(src, "server.py"), "NEW SERVER\n")
    write(os.path.join(src, "static/app.js"), "NEW JS\n")
    write(os.path.join(src, "data/should-not-copy.txt"), "NEW DATA\n")
    write(os.path.join(src, ".env"), "NEW SECRET\n")
    write(os.path.join(src, ".venv/pyvenv.cfg"), "NEW VENV\n")
    write(os.path.join(src, "tls/cert.pem"), "NEW TLS\n")
    write(os.path.join(src, "new-only.txt"), "new\n")

    def make_release(version):
        with tarfile.open(RELEASE_TAR, "w:gz") as tf:
            tf.add(src, arcname="macrolog-vtest")
        write(RELEASE_BUILD, json.dumps({"version": version}) + "\n")

    fake = os.path.join(bin_dir, "systemctl")
    write(fake, (
        "#!/bin/sh\n"
        'echo "$@" >> "$FAKE_SYSTEMCTL_LOG"\n'
        'case "$1" in\n'
        '  is-active) [ "${FAKE_SYSTEMCTL_FAIL:-0}" = "1" ] && exit 3 || exit 0 ;;\n'
        "  *) exit 0 ;;\n"
        "esac\n"
    ))
    os.chmod(fake, 0o755)
    log = os.path.join(base, "systemctl.log")
    env = dict(os.environ,
               PATH=bin_dir + os.pathsep + os.environ.get("PATH", ""),
               FAKE_SYSTEMCTL_LOG=log)

    def run_block():
        script = block.replace("$APP_DIR", app)
        path = os.path.join(base, "remote.sh")
        write(path, script)
        return subprocess.run(["bash", path], env=env,
                              capture_output=True, text=True)

    app_inode = os.stat(app).st_ino
    data_inode = os.stat(os.path.join(app, "data/important.txt")).st_ino
    before_backups = set(glob.glob("/tmp/macrolog-code-backup-*"))
    make_release("vtest")
    result = run_block()
    check("success path exits 0", result.returncode == 0,
          result.stderr.strip() or result.stdout.strip())
    check("new server code installed",
          open(os.path.join(app, "server.py")).read() == "NEW SERVER\n")
    check("new static asset installed",
          open(os.path.join(app, "static/app.js")).read() == "NEW JS\n")
    check("new-only file installed", os.path.exists(os.path.join(app, "new-only.txt")))
    check("old-only file pruned", not os.path.exists(os.path.join(app, "old-only.txt")))
    check("data preserved",
          open(os.path.join(app, "data/important.txt")).read() == "DATA\n")
    check("source data not copied",
          not os.path.exists(os.path.join(app, "data/should-not-copy.txt")))
    check(".env preserved", open(os.path.join(app, ".env")).read() == "SECRET=1\n")
    check(".venv preserved",
          open(os.path.join(app, ".venv/pyvenv.cfg")).read() == "VENV\n")
    check("tls preserved", open(os.path.join(app, "tls/cert.pem")).read() == "TLS\n")
    check("BUILD.json updated",
          json.load(open(os.path.join(app, "BUILD.json")))["version"] == "vtest")
    check("app directory was not moved", os.stat(app).st_ino == app_inode)
    check("data file was not moved",
          os.stat(os.path.join(app, "data/important.txt")).st_ino == data_inode)
    after_backups = set(glob.glob("/tmp/macrolog-code-backup-*"))
    check("code backup removed after success",
          not (after_backups - before_backups), after_backups - before_backups)
    check("systemctl stopped then started",
          "stop macrolog" in open(log).read()
          and "start macrolog" in open(log).read())

    reset_old()
    make_release("vtest2")
    env["FAKE_SYSTEMCTL_FAIL"] = "1"
    before_backups = set(glob.glob("/tmp/macrolog-code-backup-*"))
    result = run_block()
    check("failure path exits nonzero", result.returncode != 0, result.returncode)
    check("failure restores old server code",
          open(os.path.join(app, "server.py")).read() == "OLD SERVER\n")
    check("failure restores old static asset",
          open(os.path.join(app, "static/app.js")).read() == "OLD JS\n")
    check("failure restores old-only file",
          os.path.exists(os.path.join(app, "old-only.txt")))
    check("failure removes new-only file",
          not os.path.exists(os.path.join(app, "new-only.txt")))
    check("failure keeps data",
          open(os.path.join(app, "data/important.txt")).read() == "DATA\n")
    check("failure keeps .env", open(os.path.join(app, ".env")).read() == "SECRET=1\n")
    check("failure keeps BUILD.json old",
          json.load(open(os.path.join(app, "BUILD.json")))["version"] == "old")
    check("failure keeps app directory in place", os.stat(app).st_ino == app_inode)
    after_backups = set(glob.glob("/tmp/macrolog-code-backup-*"))
    check("failure keeps a code backup for inspection",
          bool(after_backups - before_backups), after_backups - before_backups)

    for path in (RELEASE_TAR, RELEASE_BUILD, RELEASE_NEW, RELEASE_UNPACK):
        if os.path.isdir(path):
            shutil.rmtree(path, ignore_errors=True)
        elif os.path.exists(path):
            os.remove(path)
    for path in after_backups - before_backups:
        shutil.rmtree(path, ignore_errors=True)
    shutil.rmtree(base, ignore_errors=True)
    return 0


if __name__ == "__main__":
    try:
        code = main()
    except Exception as exc:  # noqa: BLE001
        print(f"  FAIL test crashed: {exc}")
        code = 1
    print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
    sys.exit(code or (1 if FAIL else 0))
