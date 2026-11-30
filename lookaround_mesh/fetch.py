"""mt/7（メッシュ＋面の低解像度画像）と m/7（メッシュだけ）の取得。認証は streetlevel の Authenticator をそのまま使う。

m/7 は mt/7 から面の画像の記録（種類 3）を除いたもので、メッシュの記録は同じ。
Apple のマップ（Web 版）は m/7 を取り、面の画像は t/<面>/<ズーム> で別に取る。
"""
import threading
import time

import requests
from streetlevel.lookaround.auth import Authenticator

ENDPOINT = "https://gspe72-ssl.ls.apple.com/mnn_us/"
_auth = None
_auth_lock = threading.Lock()
_http_local = threading.local()


def _session():
    s = getattr(_http_local, "session", None)
    if s is None:
        s = requests.Session()
        _http_local.session = s
    return s


def _reset_session():
    s = getattr(_http_local, "session", None)
    if s is not None:
        try:
            s.close()
        except Exception:  # noqa: BLE001
            pass
    _http_local.session = None


def mt_url(panoid, build_id, kind="mt/7"):
    global _auth
    with _auth_lock:
        _auth = _auth or Authenticator()
        a = _auth
    s = str(panoid).zfill(20)
    path = "/".join(s[i:i + 4] for i in range(0, 20, 4))
    return a.authenticate_url(f"{ENDPOINT}{path}/{str(build_id).zfill(10)}/{kind}")


def fetch_mt(panoid, build_id, timeout=60, kind="mt/7"):
    for attempt, delay in enumerate((0.15, 0.4, None)):
        try:
            r = _session().get(mt_url(panoid, build_id, kind), timeout=timeout)
            r.raise_for_status()
            return r.content
        except requests.RequestException:
            _reset_session()
            if delay is None:
                raise
            time.sleep(delay)
