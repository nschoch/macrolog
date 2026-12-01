# Vendored dependencies

Dev/test tooling only. Nothing here is served to a browser, imported by the
app, or packaged with the server — `tools/scope_scan.mjs` uses it to check
`static/app.js`, and `tests/appjs_guard_test.py` runs that check.

## acorn 8.14.0 — MIT

`acorn/acorn.mjs` is the unmodified `dist/acorn.mjs` build from the official
`acorn@8.14.0` npm tarball (<https://github.com/acornjs/acorn>), together with
its `LICENSE` and `AUTHORS`.

**Why vendored instead of installed at test time:** the guard that uses it must
never be able to skip itself. `npm install` fails for reasons unrelated to this
repo — a root-owned `~/.npm` cache, an outbound firewall, an air-gapped CI
runner — and a check that reports "unavailable" and exits 0 has quietly stopped
protecting anything. Vendoring makes the scan offline, deterministic, and
byte-identical everywhere, at the cost of one 221 KB test-only file. The app
itself remains dependency-free with no build step.

**To refresh:**

```sh
v=8.14.0
curl -sL "https://registry.npmjs.org/acorn/-/acorn-$v.tgz" -o /tmp/acorn.tgz
tar xzf /tmp/acorn.tgz -C /tmp
cp /tmp/package/dist/acorn.mjs tools/vendor/acorn/acorn.mjs
cp /tmp/package/LICENSE /tmp/package/AUTHORS tools/vendor/acorn/
node tests/scope_scan_test.mjs   # must report all fixtures behaving correctly
```

Update the version above to match, and confirm the license is still MIT.
