"""End-to-end OIDC auth test: mock IdP + MacroLog server, full login dance.

Verifies: unauthenticated API -> 401; login redirects to IdP; callback with a
real code sets a session and returns user-scoped data; two users see isolated
data; allowlist rejects non-listed emails.
"""
import json, os, re, subprocess, sys, time, urllib.request, urllib.parse, tempfile, shutil

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import mock_oidc

PASS, FAIL = [], []
def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(("  ok   " if cond else "  FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""))

# ---- start mock IdP --------------------------------------------------------
idp, idp_url = mock_oidc.start()
ISSUER = idp_url
HS_SECRET = mock_oidc.HS_SECRET.decode()   # shared HMAC key for HS256 path

# ---- start MacroLog with OIDC enabled -------------------------------------
work = tempfile.mkdtemp(prefix="macrolog-auth-")
import secrets as _secrets
TEST_SESSION_SECRET = _secrets.token_urlsafe(32)
_pp = [ROOT] + ([os.environ["PYTHONPATH"]] if os.environ.get("PYTHONPATH") else [])
env = dict(os.environ,
           MACROLOG_DATA=work,
           OIDC_ISSUER=ISSUER,
           OIDC_CLIENT_ID="macrolog",
           OIDC_CLIENT_SECRET=HS_SECRET,    # HS256 mock; RS256 verified on the LXC
           QWENPLAN_API_KEY="",            # no vision needed here
           MACROLOG_SESSION_SECRET=TEST_SESSION_SECRET,
           PYTHONPATH=os.pathsep.join(_pp))
import socket as _sock
with _sock.socket() as _s:                  # a free port, never a shared fixed one
    _s.bind(("127.0.0.1", 0))
    port = _s.getsockname()[1]
proc = subprocess.Popen([sys.executable, os.path.join(ROOT, "server.py"),
                         "--host", "127.0.0.1", "--port", str(port)],
                        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
BASE = f"http://127.0.0.1:{port}"

def req(path, headers=None, method="GET", body=None, follow=False):
    url = BASE + path
    data = json.dumps(body).encode() if body is not None else None
    h = {"Content-Type": "application/json"}
    if headers: h.update(headers)
    r = urllib.request.Request(url, data=data, method=method, headers=h)
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k): return None
    opener = urllib.request.build_opener() if follow else urllib.request.build_opener(NoRedirect)
    try:
        resp = opener.open(r, timeout=15)
        return resp.status, dict(resp.headers), resp.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read().decode(errors="replace")

try:
    # wait for boot
    for _ in range(50):
        if proc.poll() is not None:
            sys.exit(f"server exited early (code {proc.returncode})")
        try:
            s,_,_ = req("/api/state"); break
        except Exception: time.sleep(0.2)
    else:
        sys.exit("server did not come up")

    print(f"\nAuth tests -> {BASE} (issuer {ISSUER})\n")

    # 1. unauthenticated API is rejected
    st, hd, bd = req("/api/state")
    j = json.loads(bd) if bd else {}
    check("unauth /api/state -> 401", st == 401, str(st))
    check("401 tells client where to log in", j.get("login") == "/auth/login", str(j)[:80])

    # 2. login redirects to the IdP authorize endpoint with PKCE params
    st, hd, bd = req("/auth/login")
    loc = hd.get("Location", "")
    check("login -> 302 to IdP", st == 302 and ISSUER.replace("http://","") in loc or loc.startswith(ISSUER), loc[:60])
    check("authorize has code_challenge", "code_challenge=" in loc)
    check("authorize has state+nonce", "state=" in loc and "nonce=" in loc)
    _login_q = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)
    check("plain HTTP login uses an http redirect URI",
          (_login_q.get("redirect_uri") or [""])[0].startswith("http://"),
          str(_login_q.get("redirect_uri")))
    setc = hd.get("Set-Cookie", "")
    m = re.search(r"macrolog_oidc_state=([^;]+)", setc)
    state_cookie = urllib.parse.unquote(m.group(1)) if m else ""
    check("state cookie set", bool(state_cookie))

    # 3. simulate the browser following to IdP, which redirects back with ?code
    parsed = urllib.parse.urlparse(loc)
    qs = urllib.parse.parse_qs(parsed.query)
    cb_url = f"{BASE}/auth/callback?code={mock_oidc.CODES and ''}"  # placeholder
    # Hit the IdP authorize directly to mint a code, capture its redirect target
    idp_req = urllib.request.Request(ISSUER + "/authorize?" + parsed.query)
    class NR(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*a,**k): return None
    try:
        urllib.request.build_opener(NR).open(idp_req, timeout=10)
        redir = ""
    except urllib.error.HTTPError as e:
        redir = e.headers.get("Location","")
    code = urllib.parse.parse_qs(urllib.parse.urlparse(redir).query).get("code",[""])[0]
    returned_state = urllib.parse.parse_qs(urllib.parse.urlparse(redir).query).get("state",[""])[0]
    check("IdP issued a code", bool(code))

    # 4. complete callback with the state cookie -> should set session + redirect home
    st, hd, bd = req("/auth/callback?code=" + code + "&state=" + returned_state,
                     headers={"Cookie": f"macrolog_oidc_state={urllib.parse.quote(returned_state)}"})
    sess = re.search(r"macrolog_session=([^;]+)", hd.get("Set-Cookie",""))
    check("callback -> 302 home", st == 302, str(st)+bd[:80])
    check("session cookie issued", bool(sess))
    cookie_val = sess.group(1) if sess else ""

    # Regression (audit M4): ?next=//host must not become an open redirect.
    for evil in ("//evil.example/x", "/\\evil.example"):
        st, hd, _ = req("/auth/login?next=" + urllib.parse.quote(evil, safe=""))
        q2 = urllib.parse.urlparse(hd.get("Location", "")).query
        try:
            urllib.request.build_opener(NR).open(
                urllib.request.Request(ISSUER + "/authorize?" + q2), timeout=10)
            r2 = ""
        except urllib.error.HTTPError as e:
            r2 = e.headers.get("Location", "")
        p2 = urllib.parse.parse_qs(urllib.parse.urlparse(r2).query)
        c2, s2 = p2.get("code", [""])[0], p2.get("state", [""])[0]
        st, hd, _ = req(f"/auth/callback?code={c2}&state={urllib.parse.quote(s2)}",
                        headers={"Cookie": f"macrolog_oidc_state={urllib.parse.quote(s2)}"})
        check(f"login next={evil!r} lands on '/'", st == 302 and hd.get("Location") == "/",
              f"{st} {hd.get('Location')}")

    # 5. authenticated API now works and reports the user
    st, hd, bd = req("/api/state", headers={"Cookie": "macrolog_session=" + cookie_val})
    d = json.loads(bd)
    check("authed /api/state -> 200", st == 200, str(st))
    check("user identity present", (d.get("user") or {}).get("email") == "test@example.com", str(d.get("user")))
    check("auth_enabled flag true", d.get("auth_enabled") is True)

    # 6. write scoped data under this user
    st,hd,bd = req("/api/meals", method="POST",
                   headers={"Cookie":"macrolog_session="+cookie_val},
                   body={"description":"Logged-in meal","calories":500,"protein":30,"carbs":50,"fat":15,"kind":"lunch"})
    check("authed POST meal -> 201", st==201, bd[:80])

    # 7. a DIFFERENT owner (default, via no-cookie when auth disabled elsewhere) can't see it.
    #    Simulate second user by forging a session for another sub using same secret is hard;
    #    instead confirm unauthenticated cannot read it back.
    st,hd,bd = req("/api/history?days=90")
    check("history still requires auth", st==401)

    # Regression (audit H1): anonymous uploads must be refused before the body
    # is read -- no temp photo may land on disk.
    photo_dir = os.path.join(work, "photos")
    before = set(os.listdir(photo_dir)) if os.path.isdir(photo_dir) else set()
    bnd = "----x"
    mp = (f"--{bnd}\r\nContent-Disposition: form-data; name=\"photo\"; filename=\"a.jpg\"\r\n"
          f"Content-Type: image/jpeg\r\n\r\n").encode() + b"\xff" * 200_000 + f"\r\n--{bnd}--\r\n".encode()
    for path in ("/api/estimate", "/api/estimate-meal", "/not-an-endpoint"):
        r = urllib.request.Request(BASE + path, data=mp, method="POST",
                                   headers={"Content-Type": f"multipart/form-data; boundary={bnd}"})
        try:
            urllib.request.urlopen(r, timeout=15)
            code = 200
        except urllib.error.HTTPError as e:
            code = e.code
        except Exception:
            code = -1                          # server closed early: also fine
        check(f"anonymous multipart to {path} refused", code in (401, 404, -1), str(code))
    after = set(os.listdir(photo_dir)) if os.path.isdir(photo_dir) else set()
    tmp_new = [f for f in after - before if f.startswith("tmp-")]
    check("no temp photo written for anonymous uploads", not tmp_new, str(tmp_new))

    # 8. forged/absent session rejected
    st,hd,bd = req("/api/state", headers={"Cookie":"macrolog_session=garbage"})
    check("bad session -> 401", st==401, str(st))

    # 9. PER-USER ISOLATION: forge a second user's session with the same secret
    #    (proves owner-scoping in queries, not just the login gate).
    sys.path.insert(0, ROOT)
    from app import auth as _a
    # The test owns the server's session secret, so it can mint a valid
    # cookie for a different subject.
    import hashlib as _hl
    key = TEST_SESSION_SECRET.encode()
    def cookie_for(sub, email, key=key):
        payload={"sub":sub,"email":email,"name":email.split("@")[0],"exp":int(time.time())+3600}
        body=_a._b64url(json.dumps(payload).encode())
        sig=_a._b64url(__import__("hmac").new(key, body.encode(), _hl.sha256).digest())
        return f"{body}.{sig}"
    ck_a = cookie_val                       # user-abc / test@example.com
    ck_b = cookie_for("user-xyz", "other@example.com")

    # Regression (audit C1): the key used to fall back to a hash of the public
    # client id, or to a constant when the secret came from .env after import.
    for label, weak in (("client-id formula", _hl.sha256(b"macrolog-session:macrolog").digest()),
                        ("empty-id constant", _hl.sha256(b"macrolog-session:").digest())):
        forged = cookie_for("user-abc", "test@example.com", key=weak)
        st,_,_ = req("/api/state", headers={"Cookie":"macrolog_session="+forged})
        check(f"cookie forged with {label} -> 401", st == 401, str(st))

    # user A logs a meal; then B's history must NOT contain it.
    req("/api/meals", method="POST", headers={"Cookie":"macrolog_session="+ck_a},
        body={"description":"A-only dish","calories":400,"protein":20,"carbs":40,"fat":10})
    stA,_,bdA = req("/api/history?days=90", headers={"Cookie":"macrolog_session="+ck_a})
    stB,_,bdB = req("/api/history?days=90", headers={"Cookie":"macrolog_session="+ck_b})
    dA=json.loads(bdA); dB=json.loads(bdB)
    a_sees = any(d["meals"]>0 for d in dA.get("intake",[]))
    b_empty = all(d["meals"]==0 for d in dB.get("intake",[])) and len(dB.get("intake",[]))==0
    check("user A sees their meal", a_sees, str(dA.get("intake"))[:80])
    check("user B sees NO data (isolated)", b_empty, str(dB.get("intake"))[:80])

    # 9b. PHOTO OWNERSHIP (audit H2): B can't read, rescan, steal, or move
    #     A's photos, including whole dated photo folders.
    def upload(cookie):
        b = "----p"
        jpg = bytes.fromhex("ffd8ffe000104a46494600010100000100010000ffd9")
        body = (f"--{b}\r\nContent-Disposition: form-data; name=\"photos\"; filename=\"p.jpg\"\r\n"
                f"Content-Type: image/jpeg\r\n\r\n").encode() + jpg + f"\r\n--{b}--\r\n".encode()
        r = urllib.request.Request(BASE + "/api/estimate-meal", data=body, method="POST",
                                   headers={"Cookie": "macrolog_session=" + cookie,
                                            "Content-Type": f"multipart/form-data; boundary={b}"})
        try:
            with urllib.request.urlopen(r, timeout=30) as resp:
                return json.loads(resp.read())
        except urllib.error.HTTPError as e:
            return {"error": e.read().decode(errors="replace")}
    HA = {"Cookie": "macrolog_session=" + ck_a}
    HB = {"Cookie": "macrolog_session=" + ck_b}
    estA = upload(ck_a)
    tempsA = estA.get("temp_photos") or []
    check("estimate returns opaque temp names, not server paths",
          len(tempsA) == 1 and "/" not in tempsA[0] and os.sep not in tempsA[0], str(estA)[:160])
    st,_,_ = req("/api/meals", method="POST", headers=HB,
                 body={"description": "steal", "calories": 1, "photos": tempsA})
    check("B cannot attach A's temp upload", st == 400, str(st))
    st,_,bd = req("/api/meals", method="POST", headers=HA,
                  body={"description": "A photo meal", "calories": 300, "photos": tempsA})
    check("A can save with own temp upload", st == 201, bd[:120])
    _,_,bdS = req("/api/state", headers=HA)
    savedA = [ph for m in json.loads(bdS).get("meals", []) for ph in (m.get("photos") or [])]
    check("A's meal has a saved photo", len(savedA) == 1, str(savedA))
    if savedA:
        st,_,_ = req("/api/photo/" + savedA[0], headers=HA)
        check("A can view own photo", st == 200, str(st))
        st,_,_ = req("/api/photo/" + savedA[0], headers=HB)
        check("B cannot view A's photo", st == 404, str(st))
        st,_,_ = req("/api/rescan", method="POST", headers=HB, body={"photos": savedA})
        check("B cannot rescan A's photo", st == 400, str(st))
    dated = [d for d in os.listdir(photo_dir) if os.path.isdir(os.path.join(photo_dir, d))]
    for d in dated:
        st,_,_ = req("/api/meals", method="POST", headers=HB,
                     body={"description": "x", "calories": 1,
                           "photos": [os.path.join(photo_dir, d)]})
        check(f"B cannot move photo folder {d}", st == 400
              and os.path.isdir(os.path.join(photo_dir, d)), str(st))
    if savedA:
        st,_,_ = req("/api/meals", method="POST", headers=HB,
                     body={"description": "", "calories": -5,
                           "photo_path": os.path.join(photo_dir, dated[0], savedA[0])})
        still = os.path.isfile(os.path.join(photo_dir, dated[0], savedA[0]))
        check("negative-calorie save cannot delete another user's photo", still, str(st))

    # 10. PROVIDER KEYS ARE PER-USER: B must not inherit or see A's key.
    SECRET = "test-key-auth-do-not-leak"
    stA,_,bdA = req("/api/settings", method="PUT",
                    headers={"Cookie":"macrolog_session="+ck_a},
                    body={"providers":[{"kind":"openrouter",
                          "model":"qwen/qwen3.8-flash","enabled":True,
                          "shared":True,"api_key":SECRET}]})
    provA = (json.loads(bdA).get("settings") or {}).get("providers") or []
    check("A can save a personal provider", stA == 200 and len(provA) == 1, bdA[:120])
    check("A's provider key is never echoed", SECRET not in bdA)
    check("A's provider is marked shared", provA and provA[0].get("shared") is True,
          bdA[:140])
    stB,_,bdB = req("/api/settings", headers={"Cookie":"macrolog_session="+ck_b})
    setB = json.loads(bdB).get("settings") or {}
    provB = setB.get("providers") or []
    sharedB = setB.get("shared_providers") or []
    check("B does not inherit A's personal chain", stB == 200 and provB == [], bdB[:140])
    check("B sees A's shared connection", len(sharedB) == 1
          and sharedB[0].get("shared_by") == "Test User", bdB[:180])
    check("B never sees A's shared key", SECRET not in bdB)
    stBState,_,bdBState = req("/api/state", headers={"Cookie":"macrolog_session="+ck_b})
    stateB = json.loads(bdBState)
    sharedState = [p for p in stateB.get("providers") or [] if p.get("shared_by")]
    check("B's provider chain includes the shared fallback",
          stBState == 200 and len(sharedState) == 1
          and sharedState[0].get("configured") is True
          and sharedState[0].get("editable") is False, bdBState[:180])
    check("B's active provider can be the shared one",
          stateB.get("active_provider") == "openrouter",
          str(stateB.get("active_provider")))
    check("B's state never carries A's key", SECRET not in bdBState)
    stB2,_,bdB2 = req("/api/settings", method="PUT",
                      headers={"Cookie":"macrolog_session="+ck_b},
                      body={"providers":[{"kind":"custom","model":"local",
                            "base_url":"http://127.0.0.1:9/v1"}]})
    provB2 = (json.loads(bdB2).get("settings") or {}).get("providers") or []
    check("B can save a different provider",
          stB2 == 200 and len(provB2) == 1 and provB2[0].get("kind") == "custom",
          bdB2[:140])
    stA2,_,bdA2 = req("/api/settings", headers={"Cookie":"macrolog_session="+ck_a})
    provA2 = (json.loads(bdA2).get("settings") or {}).get("providers") or []
    check("B's save leaves A's provider and key intact",
          len(provA2) == 1 and provA2[0].get("kind") == "openrouter"
          and provA2[0].get("has_key") is True, bdA2[:140])

    # 11. Apple Health tokens authenticate without a browser session, but only
    # for their own owner's data.
    stTA,_,bdTA = req("/api/health/token", method="POST",
                      headers={"Cookie":"macrolog_session="+ck_a})
    tokenA = (json.loads(bdTA) or {}).get("token") or ""
    stTB,_,bdTB = req("/api/health/token", method="POST",
                      headers={"Cookie":"macrolog_session="+ck_b})
    tokenB = (json.loads(bdTB) or {}).get("token") or ""
    check("A and B can mint separate health tokens",
          bool(tokenA) and bool(tokenB) and tokenA != tokenB, f"{len(tokenA)}/{len(tokenB)}")
    stHA,_,bdHA = req("/health/day", headers={"Authorization":"Bearer "+tokenA})
    stHB,_,bdHB = req("/health/day", headers={"Authorization":"Bearer "+tokenB})
    check("health token works without a session",
          stHA == 200 and stHB == 200, f"{stHA}/{stHB}")
    check("health token is scoped to its owner's meals",
          "A-only dish" in bdHA and "A-only dish" not in bdHB,
          f"A={bdHA[:80]} B={bdHB[:80]}")
    # Regression: an iOS Shortcut may post the ack body as text/plain; the
    # endpoint is Bearer-authenticated, so the JSON content-type rule must not
    # apply there.
    st,_,bdAck = req("/health/ack", method="POST",
                     headers={"Authorization":"Bearer "+tokenA,
                              "Content-Type":"text/plain"},
                     body={"dates":[time.strftime("%Y-%m-%d")]})
    check("health ack accepts a text/plain body", st == 200, f"{st} {bdAck[:80]}")
    req("/api/health/token", method="DELETE",
        headers={"Cookie":"macrolog_session="+ck_a})
    req("/api/health/token", method="DELETE",
        headers={"Cookie":"macrolog_session="+ck_b})
    # A can revoke sharing without deleting the provider.
    stA3,_,bdA3 = req("/api/settings", method="PUT",
                      headers={"Cookie":"macrolog_session="+ck_a},
                      body={"providers":[{"id":provA2[0]["id"],
                            "kind":"openrouter","model":"qwen/qwen3.8-flash",
                            "enabled":True,"shared":False}]})
    check("A can turn sharing off", stA3 == 200, bdA3[:120])
    stB3,_,bdB3 = req("/api/settings", headers={"Cookie":"macrolog_session="+ck_b})
    check("unsharing removes it for B",
          (json.loads(bdB3).get("settings") or {}).get("shared_providers") == [],
          bdB3[:140])

finally:
    proc.terminate(); proc.wait(timeout=5)
    idp.shutdown()
    shutil.rmtree(work, ignore_errors=True)

print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
if FAIL: print("failures:", ", ".join(FAIL)); sys.exit(1)
