"""Look Around をブラウザで見るためのサーバー（地図 → パノラマ → 隣へ移動）。

    python web/server.py [ポート]          # 既定 8780、http://localhost:8780/

ブラウザから Apple のサーバーへは直接取りに行けない（URL の署名が要り、CORS も無く、
面の画像は HEIC）。そこでこのサーバーが間に立ち、次のものを返す:

    GET /api/nearest?lat=..&lon=..[&t=..&exclude=..]  地点にいちばん近いパノラマ（t: 同じ日の撮影を優先）
    GET /api/pano/<id>/<build_id>            面ごとの向きと投影、隣のパノラマ、同じ場所の別の日付
    GET /api/face/<id>/<build_id>/<面>/<z>.jpg  面の画像（z は 0〜7。7 がいちばん粗い）
    GET /api/faces/<id>/<build_id>?z=..&f=0,1,5  いくつかの面の画像を 1 つの応答で（Apple へは並べて取る）
    GET /api/travel/<id>/<build_id>[?full=1&yaw=..]  情報・メッシュ・ズーム 7 の 6 面を 1 つの応答で。
                                             yaw があれば、その向きの面のズーム 3 を裏で取り始める
    GET /api/mesh/<id>/<build_id>.bin        面ごとのメッシュ（移動の描画用。引き伸ばされた三角形は除く。?all=1 で全部）
    GET /api/path?lat0=..&lon0=..&lat1=..&lon1=..[&t=..&from=..&to=..]  2 点の間のパノラマ（線に沿って 8 m おき）
    GET /api/coverage/<x>/<y>                被覆タイル（z17）の撮影の線
    GET /api/warm?lat=..&lon=..[&r=..]       周りの被覆タイルを裏で読んでおく（止まっている間の下準備）
    GET /api/nearest?..&warm=1[&yaw=..]      見つけたパノラマの mt/7・メッシュ・（向きの）ズーム 3 も裏で取っておく

面の向きは m/7 の種類 0 の行列（局所 → ECEF）をパノラマの位置の東・北・上に直したもの、
投影は種類 10 の (su, sv, ou, ov)（docs/FORMAT.md）。m/7 は mt/7 から面の画像を除いたもので、
面の画像は Apple のマップと同じく t/<面>/<ズーム> で別に取る（ズーム 7 は mt/7 の中の画像と同一）。
ブラウザ側は視線を面の局所座標に直し、u = atan2(y, x)、v = asin(z)（下向きが正）から
(u·su + ou + 1) / 2、(v·sv + ov + 1) / 2 で画像を引く（scripts/pano_view.py と同じ対応、
上下の帽子の面も同じ式）。

取ったもの（m/7、JPEG にした面の画像、被覆タイル）は out/web_cache に残し、次からはそれを使う。
Look Around のデータは Apple の著作物。手元で見るためのもので、取ったデータを再配布しないこと。
"""
import heapq
import io
import json
import math
import os
import re
import struct
import sys
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np
import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import lookaround_mesh as lm  # noqa: E402
from lookaround_mesh.fetch import fetch_mt  # noqa: E402

STATIC = os.path.join(ROOT, "web", "static")
CACHE = os.path.join(ROOT, "out", "web_cache")
TILE_ZOOM = 17
NEIGHBOR_RADIUS = 40.0     # 隣として出す範囲 [m]
SECTOR = 30.0              # 方位の区切り [度]。区切りごとに 1 枚だけ出す
SAME_PLACE = 6.0           # 同じ場所の別の日付として出す範囲 [m]
SAME_RUN = 900.0           # 同一走行とみなす時刻差 [秒]（15 分以内）
SAME_DAY = 12 * 3600.0     # 同じ日とみなす時刻差 [秒]（12 時間以内）

os.makedirs(CACHE, exist_ok=True)

_auth = None
_auth_lock = threading.Lock()
_http_local = threading.local()
_heif_ready = False
_heif_lock = threading.Lock()
_prefetch_pool = ThreadPoolExecutor(max_workers=8)
_face_pool = ThreadPoolExecutor(max_workers=16)
_mesh_wait_pool = ThreadPoolExecutor(max_workers=16)   # メッシュの組み立て（別プロセス）を待つだけ。_prefetch_pool と分けて詰まらせない   # Apple から面の画像を取る（待ちは通信なのでスレッドで足りる）


def view_faces(g, yaw):
    """向き yaw [度、北から時計回り] を向いている帯の面と、地面の面（ブラウザの travelFaces と同じ選び方）。"""
    dx, dy = math.sin(math.radians(yaw)), math.cos(math.radians(yaw))
    out = [5]
    for f in g["faces"][:4]:
        fx, fy = f["C"][0][0], f["C"][1][0]
        n = math.hypot(fx, fy) or 1.0
        if (fx * dx + fy * dy) / n > 0.2:
            out.append(f["face"])
    return out


def warm_pano(pid, bid, yaw=None, watertight=False):
    """mt/7 とメッシュ、（向きがあれば）その向きの面のズーム 3 を取って、ディスクに置いておく。"""
    try:
        g = pano_geometry(pid, bid)
        if yaw is not None:
            for f in view_faces(g, yaw):
                _face_pool.submit(face_jpeg, pid, bid, f, 3)
        pano_mesh(pid, bid, watertight=watertight)
    except Exception:  # noqa: BLE001
        pass


def front_face(g, yaw):
    """向き yaw [度] にいちばん正面を向けている帯の面（0〜3）。"""
    dx, dy = math.sin(math.radians(yaw)), math.cos(math.radians(yaw))
    def score(f):
        fx, fy = f["C"][0][0], f["C"][1][0]
        return (fx * dx + fy * dy) / (math.hypot(fx, fy) or 1.0)
    return max(g["faces"][:4], key=score)["face"]


def faces_bundle(pid, bid, faces, zoom):
    """面の画像を Apple から並べて取り、1 つの応答にまとめる: u32 数、面ごとに u32 面、u32 長さ、JPEG。"""
    futs = [(f, _face_pool.submit(face_jpeg, pid, bid, f, zoom)) for f in faces]
    parts = []
    for f, fu in futs:
        try:
            jpg = fu.result()
        except Exception:  # noqa: BLE001
            continue
        parts.append(struct.pack("<II", f, len(jpg)) + jpg)
    return struct.pack("<I", len(parts)) + b"".join(parts)


def prefetch_travel(items, keep_stretched=False, watertight=False, yaw=None):
    """途中パノラマの先頭最大 8 枚をバックグラウンドで事前取得・キャッシュする。
    yaw（見ている向き）があれば、mt/7 を取った直後に正面 1 面のズーム 4 も取っておく。
    進む向きを見ているとき（±60°）は、ブラウザが道に沿って向きを変えるので、そこでの道の向きの面を選ぶ。"""
    def _heading(i):
        a, b = items[max(0, i - 1)], items[min(len(items) - 1, i + 1)]
        dx = (b["lon"] - a["lon"]) * math.cos(math.radians(a["lat"]))
        dy = b["lat"] - a["lat"]
        return math.degrees(math.atan2(dx, dy)) if (dx or dy) else yaw

    follow = yaw is not None and abs((_heading(0) - yaw + 180) % 360 - 180) <= 60

    def _job(pid, bid, zoom, yaw):
        try:
            if yaw is not None:
                _face_pool.submit(face_jpeg, pid, bid, front_face(pano_geometry(pid, bid), yaw), zoom)
            travel_bundle(pid, bid, keep_stretched=keep_stretched, watertight=watertight)
        except Exception:  # noqa: BLE001
            pass

    # Apple と同じく、最初の 2 枚と最後の 2 枚（ゆっくり動く所）は正面をズーム 3、中ほどはズーム 4
    n = len(items)
    for i, q in enumerate(items):
        _prefetch_pool.submit(_job, int(q["id"]), int(q["build_id"]), 3 if (i < 2 or i >= n - 2) else 4,
                              _heading(i) if follow else yaw)


def http_session():
    s = getattr(_http_local, "session", None)
    if s is None:
        s = requests.Session()
        _http_local.session = s
    return s


def reset_http_session():
    s = getattr(_http_local, "session", None)
    if s is not None:
        try:
            s.close()
        except Exception:  # noqa: BLE001
            pass
    _http_local.session = None


def ensure_heif():
    global _heif_ready
    if _heif_ready:
        return
    with _heif_lock:
        if not _heif_ready:
            from pillow_heif import register_heif_opener
            register_heif_opener()
            _heif_ready = True


def auth():
    global _auth
    with _auth_lock:
        if _auth is None:
            from streetlevel.lookaround.auth import Authenticator
            _auth = Authenticator()
        return _auth


# ---- 被覆タイル ----------------------------------------------------------

class Tile:
    """1 枚の被覆タイル。パノラマを numpy の列で持つ（1 枚に数千件ある）。"""

    def __init__(self, panos):
        self.panos = panos
        self.lat = np.array([p.lat for p in panos])
        self.lon = np.array([p.lon for p in panos])
        self.t = np.array([p.date.timestamp() if p.date else 0.0 for p in panos])


_tiles = {}
_tile_locks = {}
_tiles_lock = threading.Lock()


def tile(x, y):
    with _tiles_lock:
        if (x, y) in _tiles:
            return _tiles[(x, y)]
        lock = _tile_locks.setdefault((x, y), threading.Lock())
    with lock:
        if (x, y) in _tiles:
            return _tiles[(x, y)]
        from streetlevel.lookaround import get_coverage_tile
        ct = get_coverage_tile(x, y, session=http_session())
        t = Tile(ct.panos)
        with _tiles_lock:
            _tiles[(x, y)] = t
            if len(_tiles) > 64:                       # 古いものから捨てる
                _tiles.pop(next(iter(_tiles)))
        return t


def tile_xy(lat, lon):
    from streetlevel.geo import wgs84_to_tile_coord
    return wgs84_to_tile_coord(lat, lon, TILE_ZOOM)


def tiles_around(lat, lon, radius):
    """(lat, lon) から radius [m] の四角に掛かるタイル。"""
    dlat = radius / 111320.0
    dlon = radius / (111320.0 * math.cos(math.radians(lat)))
    x0, y0 = tile_xy(lat + dlat, lon - dlon)
    x1, y1 = tile_xy(lat - dlat, lon + dlon)
    return [tile(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]


def local_offsets(t, lat, lon):
    """タイルの全パノラマの (lat, lon) からの東・北 [m]（数十 m なら平面で十分）。"""
    e = (t.lon - lon) * 111320.0 * math.cos(math.radians(lat))
    n = (t.lat - lat) * 111320.0
    return e, n


def pano_alt(p):
    """被覆タイルの raw_altitude から WGS84 楕円体高 [m] を高速計算する。"""
    raw = getattr(p, "raw_altitude", None)
    if raw is None:
        return None
    a, e2 = 6378137.0, 6.69437999014e-3
    tile_coord = getattr(p, "tile", None)
    if tile_coord is not None:
        lat_r = math.atan(math.sinh(math.pi * (1.0 - 2.0 * tile_coord[1] / (1 << TILE_ZOOM))))
    else:
        lat_r = math.radians(p.lat)
    rx = a / math.sqrt(1.0 - e2 * math.sin(lat_r) ** 2) * math.cos(lat_r)
    tile_w = 2.0 * rx * math.sin(math.pi / (1 << TILE_ZOOM))
    return round(tile_w * (raw / 16383.0), 3)


def summary(p):
    return {"id": str(p.id), "build_id": p.build_id, "lat": p.lat, "lon": p.lon,
            "alt": pano_alt(p),
            "date": p.date.astimezone(timezone.utc).isoformat() if p.date else None,
            "type": p.coverage_type.name.lower() if p.coverage_type else None}


LEVEL_MAX = 8.0     # 別の階の道とみなす標高の差 [m]


def nearest(lat, lon, radius=60.0, prefer_t=None, exclude=None, alt=None):
    """地点にいちばん近いパノラマ。

    いちばん近いものから 5 m 以内の候補のうち、prefer_t（UNIX 時刻）があれば同じ日（12 時間以内）の
    撮影でいちばん近いもの、なければいちばん新しいもの。exclude の id は除く。
    alt（標高 [m]）があれば、それと LEVEL_MAX m 以内のパノラマだけから選ぶ（高架の上や地下のトンネルの
    道を選ばない）。そういうパノラマがなければ標高は見ない。
    """
    cands = []
    for t in tiles_around(lat, lon, radius):
        if not t.panos:
            continue
        e, n = local_offsets(t, lat, lon)
        d = np.hypot(e, n)
        for i in np.flatnonzero(d < radius):
            if t.panos[i].id != exclude:
                cands.append((d[i], t.t[i], t.panos[i]))
    if not cands:
        return None
    if alt is not None:
        level = [c for c in cands if (a := pano_alt(c[2])) is None or abs(a - alt) < LEVEL_MAX]
        if level:
            cands = level
    dmin = min(c[0] for c in cands)
    close = [c for c in cands if c[0] < dmin + 5.0]
    if prefer_t is not None:
        same_run = [c for c in close if abs(c[1] - prefer_t) < SAME_RUN]
        if same_run:
            return min(same_run, key=lambda c: c[0])[2]
        same_day = [c for c in close if abs(c[1] - prefer_t) < SAME_DAY]
        if same_day:
            return min(same_day, key=lambda c: c[0])[2]
    return max(close, key=lambda c: c[1])[2]


def find_pano(pid, lat_hint=None, lon_hint=None):
    """id からパノラマを探す（読み込み済みのタイルから）。"""
    for t in list(_tiles.values()):
        for p in t.panos:
            if p.id == pid:
                return p
    return None


def neighbors(p):
    """隣のパノラマ: 方位の区切りごとに、同じ日の撮影を優先していちばん近いもの。"""
    sectors = {}
    same_place = []
    for t in tiles_around(p.lat, p.lon, NEIGHBOR_RADIUS):
        if not t.panos:
            continue
        e, n = local_offsets(t, p.lat, p.lon)
        d = np.hypot(e, n)
        t0 = p.date.timestamp() if p.date else 0.0
        for i in np.flatnonzero(d < NEIGHBOR_RADIUS):
            q = t.panos[i]
            if q.id == p.id:
                continue
            same_run = abs(t.t[i] - t0) < SAME_RUN
            same_day = abs(t.t[i] - t0) < SAME_DAY
            if d[i] < SAME_PLACE and not same_day:
                same_place.append((d[i], q))
            if d[i] < 1.0:
                continue
            bearing = math.degrees(math.atan2(e[i], n[i])) % 360
            k = int(bearing // SECTOR)
            # 同一走行（15 分以内）を最優先、同日別時間帯・別日は順にペナルティ
            score = d[i] + (0.0 if same_run else (12.0 if same_day else 30.0))
            if k not in sectors or score < sectors[k][0]:
                sectors[k] = (score, d[i], e[i], n[i], q)
    out = [dict(summary(q), e=float(e), n=float(n), dist=float(d))
           for _, d, e, n, q in sectors.values()]
    # 同じ場所の別の日付: 日付ごとにいちばん近いもの
    by_day = {}
    for d, q in sorted(same_place, key=lambda c: c[0]):
        day = q.date.date().isoformat() if q.date else "?"
        by_day.setdefault(day, q)
    dates = sorted((summary(q) for q in by_day.values()), key=lambda s: s["date"] or "", reverse=True)
    return out, dates


# ---- mt/7 と面の画像 ------------------------------------------------------

_locks = {}
_locks_lock = threading.Lock()


def keyed_lock(key):
    with _locks_lock:
        return _locks.setdefault(key, threading.Lock())


def mt7(pid, bid, need_images=False):
    """mt/7（メッシュ＋z=7 6面画像）を一括取得する。既存キャッシュ m/7 も互換利用。"""
    mt_path = os.path.join(CACHE, f"{pid}_{bid}_mt7.bin")
    m_path = os.path.join(CACHE, f"{pid}_{bid}_m7.bin")
    with keyed_lock(mt_path):
        if os.path.exists(mt_path):
            return open(mt_path, "rb").read()
        if not need_images and os.path.exists(m_path):
            return open(m_path, "rb").read()
        data = fetch_mt(pid, bid, kind="mt/7")
        open(mt_path + ".tmp", "wb").write(data)
        os.replace(mt_path + ".tmp", mt_path)
        return data


_z7_names = {}


def face_path(pid, bid, face, zoom):
    """面の画像の保存先。

    低解像度画像の並びがふつうと違うファイルは、以前は面を取り違えて _z7.jpg に保存していたので、名前を分ける。
    """
    name = f"z{zoom}"
    if zoom == 7:
        key = (int(pid), int(bid))
        name = _z7_names.get(key)
        if name is None:
            name = "z7"
            mt_path = os.path.join(CACHE, f"{pid}_{bid}_mt7.bin")
            if os.path.exists(mt_path):
                try:
                    order = lm.face_image_order(open(mt_path, "rb").read())
                    name = "z7" if order == sorted(order) else "z7b"
                    _z7_names[key] = name
                except ValueError:
                    pass
    return os.path.join(CACHE, f"{pid}_{bid}_f{face}_{name}.jpg")


def enu_basis(p):
    up = p / np.linalg.norm(p)
    east = np.cross([0.0, 0.0, 1.0], up)
    east /= np.linalg.norm(east)
    return np.array([east, np.cross(up, east), up])


def ecef_to_latlon_alt(p):
    x, y, z = p
    a, e2 = 6378137.0, 6.69437999014e-3
    lon = math.atan2(y, x)
    r = math.hypot(x, y)
    lat = math.atan2(z, r * (1 - e2))
    for _ in range(5):
        n = a / math.sqrt(1 - e2 * math.sin(lat) ** 2)
        lat = math.atan2(z + e2 * n * math.sin(lat), r)
    n = a / math.sqrt(1 - e2 * math.sin(lat) ** 2)
    cos_lat = math.cos(lat)
    alt = (r / cos_lat - n) if abs(cos_lat) > 1e-6 else (abs(z) / abs(math.sin(lat)) - n * (1 - e2))
    return math.degrees(lat), math.degrees(lon), round(alt, 3)


def ecef_to_latlon(p):
    lat, lon, _ = ecef_to_latlon_alt(p)
    return lat, lon


def pano_geometry(pid, bid):
    """面ごとに、東・北・上の視線 d を面の局所座標に移す行列 C（loc = d @ C）と投影。"""
    blob = mt7(pid, bid)
    ms = lm.meshes(blob)
    pos = lm.header(ms[0])[0][:3, 3]
    E = enu_basis(pos)
    faces = []
    for f, m in enumerate(ms):
        M = lm.header(m)[0][:3, :3]
        C = E @ M
        faces.append({"face": f, "C": C.round(9).tolist(), "proj": list(lm.projection(m))})
    lat, lon, alt = ecef_to_latlon_alt(pos)
    return {"faces": faces, "ecef": pos.tolist(), "lat": lat, "lon": lon, "alt": alt}


def stretched(enu, tris):
    """奥行きの段差をまたいで引き伸ばされた三角形（手前の物と奥の壁をつなぐ「ゴムの膜」）。

    水平でなく（地面は遠くでも残す）、パノラマからの視線とほぼ平行（|cos| < 0.2）で、
    3 頂点の距離が 25 % 以上違うもの。渋谷のサンプル 1 枚で全体の約 25 %。
    """
    a, b, c = enu[tris[:, 0]], enu[tris[:, 1]], enu[tris[:, 2]]
    n = np.cross(b - a, c - a)
    n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-12
    cen = (a + b + c) / 3
    facing = np.abs((n * cen).sum(1)) / (np.linalg.norm(cen, axis=1) + 1e-12)
    r = np.linalg.norm(np.stack([a, b, c]), axis=2)
    ratio = r.max(0) / np.maximum(r.min(0), 1e-6)
    horizontal = np.abs(n[:, 2]) > 0.85
    return ~horizontal & (facing < 0.2) & (ratio > 1.25)


def sky_ribbons(P, enu, tris):
    """空境界（w <= 4 = 250m 以上）や上空の極端な遠景引き伸ばしリボンだけを除く（水密合成用）。"""
    w = P[:, 2]
    r = np.linalg.norm(enu, axis=1)
    tr = r[tris]
    ratio = tr.max(1) / np.maximum(tr.min(1), 1e-6)
    cen_z = (enu[tris[:, 0], 2] + enu[tris[:, 1], 2] + enu[tris[:, 2], 2]) / 3.0
    return (w[tris].min(1) <= 4) | ((cen_z > -1.0) & (tr.max(1) > 100.0) & (ratio > 2.2))


def face_score(enu, C, proj):
    """方向 enu（東・北・上）が面の画像のどれだけ中心寄りか: max(|正規化 u|, |正規化 v|)。範囲外は inf。"""
    loc = enu @ C
    r = np.linalg.norm(loc, axis=1)
    with np.errstate(invalid="ignore", divide="ignore"):
        d = loc / r[:, None]
        su, sv, ou, ov = proj
        ns = np.arctan2(d[:, 1], d[:, 0]) * su + ou
        nt = np.arcsin(np.clip(d[:, 2], -1, 1)) * sv + ov
        sc = np.maximum(np.abs(ns), np.abs(nt))
    ok = (d[:, 0] > 0) & (sc <= 1)
    return np.where(ok & np.isfinite(sc), sc, np.inf)


def pano_mesh(pid, bid, keep_stretched=False, watertight=False):
    """面ごとのメッシュ（移動のときの描画用）をバイナリで。

    座標はパノラマの位置を原点にした東・北・上 [m]、テクスチャ座標は面の画像の (s, 1 − t)。
    空（w = 0）の頂点を含む三角形は除く（空は球の描画に任せる）。
    keep_stretched=False かつ watertight=False のときは引き伸ばされた三角形（stretched）も除く。
    watertight=True のときは引き伸ばし三角形を残して面どうしの重なりだけを整理する（US11099722 合成用）。
    形式: u32 面の数、面ごとに u32 頂点数 V、u32 三角形数 F、f32 位置 V×3、f32 UV V×2、u32 番号 F×3。
    """
    suffix = "_all" if keep_stretched else ("_wt3" if watertight else "_v3")
    path = os.path.join(CACHE, f"{pid}_{bid}_mesh{suffix}.bin")
    with keyed_lock(path):
        if os.path.exists(path):
            return open(path, "rb").read()
        mt7(pid, bid)                     # 通信はこのプロセスで（ディスクに置く）
        # 組み立て（Edgebreaker の解読など）は CPU だけを使う。スレッドでは GIL で 1 枚ずつしか進まないので、
        # 別のプロセスで並べて組む（途中のパノラマ 8 枚を同時に組むと、スレッドでは 8 倍待つ）
        try:
            return mesh_pool().submit(_build_mesh, pid, bid, keep_stretched, watertight, path).result()
        except Exception:  # noqa: BLE001
            return _build_mesh(pid, bid, keep_stretched, watertight, path)


_mesh_pool = None
_mesh_pool_lock = threading.Lock()


def mesh_pool():
    global _mesh_pool
    with _mesh_pool_lock:
        if _mesh_pool is None:
            from concurrent.futures import ProcessPoolExecutor
            _mesh_pool = ProcessPoolExecutor(max_workers=max(2, min(8, (os.cpu_count() or 4) - 2)))
        return _mesh_pool


def _warm_worker():
    """メッシュ用のプロセスで、組み立てに使うものを先に読み込んでおく。"""
    from lookaround_mesh.vertices import to_local  # noqa: F401
    time.sleep(0.2)          # 同じプロセスに続けて割り当てられないよう、少しだけ占める


def _build_mesh(pid, bid, keep_stretched, watertight, path):
    """pano_mesh の中身（別のプロセスで動く）。mt/7 はディスクから読む。"""
    from lookaround_mesh.vertices import ANGLE, to_local
    ms = lm.meshes(mt7(pid, bid))
    E = enu_basis(lm.header(ms[0])[0][:3, 3])
    # 面どうしは端で少し重なる（帯なら約 3.5°）。重なりの三角形を両方描くと同じ奥行きでちらつくので、
    # 各頂点を「いちばん中心寄りに写している面」の担当とし、頂点が 1 つでも自分の担当の三角形だけ残す
    # （境目では 1 列だけ重なり、すき間はできない）。帯どうしの境目は担当範囲（前後 ±1016、横 ±554 mrad、
    # docs/FORMAT.md）と一致する。
    faces = [(E @ lm.header(m)[0][:3, :3], lm.projection(m)) for m in ms]
    parts = [np.uint32(len(ms)).tobytes()]
    for fi, m in enumerate(ms):
        M = lm.header(m)[0][:3, :3]
        tris, P = lm.face_mesh(m)
        tris = np.asarray(tris, np.int64).reshape(-1, 3)
        tris = tris[(P[tris, 2] > 0).all(1)]             # 空を含む三角形は除く
        if len(tris):
            with np.errstate(invalid="ignore", divide="ignore"):
                enu_all = (to_local(P) @ M.T) @ E.T
            if not keep_stretched:
                if watertight:
                    tris = tris[~sky_ribbons(P, enu_all, tris)]
                else:
                    tris = tris[~stretched(enu_all, tris)]
                scores = np.stack([face_score(enu_all, C, pr) for C, pr in faces])
                mine = scores[fi] <= scores.min(0) + 1e-9
                tris = tris[mine[tris].any(1)]
        used = np.unique(tris)
        remap = np.full(len(P), -1, np.int64)
        remap[used] = np.arange(len(used))
        P = P[used]
        enu = (to_local(P) @ M.T) @ E.T                  # 局所 → ECEF の向き → 東・北・上
        su, sv, ou, ov = lm.projection(m)
        s = (P[:, 0] * ANGLE * su + ou + 1) / 2
        t = (P[:, 1] * ANGLE * sv + ov + 1) / 2
        uv = np.c_[s, 1 - t]
        parts += [np.array([len(P), len(tris)], np.uint32).tobytes(),
                  enu.astype("<f4").tobytes(), uv.astype("<f4").tobytes(),
                  remap[tris].astype("<u4").tobytes()]
    data = b"".join(parts)
    open(path + ".tmp", "wb").write(data)
    os.replace(path + ".tmp", path)
    return data


def travel_bundle(pid, bid, yaw=None, keep_stretched=False, watertight=False, full=False):
    """途中パノラマ／一括取得用: 幾何情報・メッシュ・全 6 面の z=7 JPEG を 1 レスポンスにまとめる。"""
    g = pano_geometry(pid, bid)
    # メッシュは別のプロセスで、隣探し（被覆タイルの取得）と同時に組む
    mesh_fut = _mesh_wait_pool.submit(pano_mesh, pid, bid, keep_stretched, watertight)
    if yaw is not None:
        # 行き先: ブラウザが情報を受け取ってからズーム 3 を頼むより先に、ここで Apple へ頼んでおく。
        # あとで来た /api/faces や /api/face は同じ鍵の錠で待つので、二重には取らない
        for f in view_faces(g, yaw):
            _face_pool.submit(face_jpeg, pid, bid, f, 3)
    if full:
        p = find_pano(pid)
        if p is None:
            tiles_around(g["lat"], g["lon"], 1.0)
            p = find_pano(pid)
        if p is not None:
            g["pano"] = summary(p)
            g["neighbors"], g["dates"] = neighbors(p)
        else:
            g["pano"] = {"id": str(pid), "build_id": bid, "lat": g["lat"], "lon": g["lon"], "alt": g["alt"]}
            g["neighbors"], g["dates"] = [], []
    else:
        g["pano"] = {"id": str(pid), "build_id": bid, "lat": g["lat"], "lon": g["lon"], "alt": g["alt"]}
        g["neighbors"] = []
        g["dates"] = []
    meta_bytes = json.dumps(g, separators=(",", ":")).encode()

    face_ids = list(range(len(g["faces"])))
    face_paths = [face_path(pid, bid, fi, 7) for fi in face_ids]
    if not all(os.path.exists(fp) for fp in face_paths):
        try:
            imgs = lm.face_images(mt7(pid, bid, need_images=True))
        except Exception:  # noqa: BLE001
            imgs = None
        if imgs:
            from PIL import Image
            ensure_heif()
            for fi, fp in zip(face_ids, face_paths):
                if os.path.exists(fp) or fi >= len(imgs):
                    continue
                with keyed_lock(fp):
                    if not os.path.exists(fp):
                        try:
                            img = Image.open(io.BytesIO(imgs[fi])).convert("RGB")
                            img.save(fp + ".tmp", "JPEG", quality=80)
                            os.replace(fp + ".tmp", fp)
                        except Exception:  # noqa: BLE001
                            pass

    faces_out = []
    for fi, fp in zip(face_ids, face_paths):
        try:
            jpg = None
            if os.path.exists(fp):
                with keyed_lock(fp):
                    if os.path.exists(fp):
                        jpg = open(fp, "rb").read()
            if jpg is None:
                jpg = face_jpeg(pid, bid, fi, 7)
            faces_out.append((fi, jpg))
        except Exception:  # noqa: BLE001
            pass

    mesh_bytes = mesh_fut.result()
    parts = [
        struct.pack("<I", len(meta_bytes)), meta_bytes,
        struct.pack("<I", len(mesh_bytes)), mesh_bytes,
        struct.pack("<I", len(faces_out)),
    ]
    for fi, jpg in faces_out:
        parts += [struct.pack("<II", fi, len(jpg)), jpg]
    return b"".join(parts)


def _limit_even(items, limit=16, keep_ends=3):
    """多すぎれば間引く。両端の keep_ends 枚（ゆっくり動く所の細かい間隔）は残し、中ほどを均等に間引く。"""
    if len(items) <= limit:
        return items
    if keep_ends and limit > 2 * keep_ends:
        head, mid, tail = items[:keep_ends], items[keep_ends:-keep_ends], items[-keep_ends:]
        return head + _limit_even(mid, limit - 2 * keep_ends, 0) + tail
    idx = np.unique(np.round(np.linspace(0, len(items) - 1, limit)).astype(int))
    return [items[int(i)] for i in idx]


def _fallback_linear_path(cands, L, prefer_t, spacing):
    if prefer_t is not None:
        same_run = [c for c in cands if abs(c[2] - prefer_t) < SAME_RUN]
        if same_run:
            cands = same_run
        else:
            same_day = [c for c in cands if abs(c[2] - prefer_t) < SAME_DAY]
            if same_day:
                cands = same_day
    out, last = [], 0.0
    for c in sorted(cands, key=lambda c: (round(c[0] / spacing), c[1])):
        if c[0] - last >= spacing and c[0] < L - spacing / 2:
            out.append(dict(summary(c[3]), along=float(c[0])))
            last = c[0]
    return _limit_even(out, 16)


def _drop_detours(out, prefer_t):
    """前後の 2 枚が同じ走行（60 秒以内）なのに、間の 1 枚だけ別の周回（どちらとも 10 秒以上離れた撮影）なら除く。
    途中の 1 枚だけ車や人が入れ替わって見えるのを防ぐ（除いた所は前後の 2 枚の間を直接進む）。"""
    def t(x):
        try:
            return datetime.fromisoformat(x["date"]).timestamp() if x.get("date") else None
        except (TypeError, ValueError):
            return None
    keep = list(out)
    changed = True
    while changed:
        changed = False
        for i in range(len(keep)):
            ti = t(keep[i])
            tp = t(keep[i - 1]) if i > 0 else prefer_t
            tn = t(keep[i + 1]) if i + 1 < len(keep) else None
            if None in (ti, tp, tn):
                continue
            if abs(ti - tp) >= 10 and abs(tn - ti) >= 10 and abs(tn - tp) < 60:
                del keep[i]
                changed = True
                break
    return keep


SPACING_END, SPACING_RAMP, SPACING_MID = 4.0, 25.0, (10.0, 20.0)   # 途中のパノラマの間隔 [m]（撮影はおよそ 5 m おきなので、端は 4 m 以上で次を採る）
MAX_WAYPOINTS = 20
CAPTURE_STEP = 4.5      # 車の撮影の間隔の目安 [m]。間隔はこの半分まで短くてもよい（いちばん近い 1 枚を採る）


def _run_path(nodes, bx, by, t_ref, spacing_at, exclude, ratio=1.25, lead=14.0):
    """1 回の走行だけをたどる道筋。t_ref に撮った 1 枚から、撮った順に前後へたどって、もう一方の端に着くまで。

    Apple のマップと同じく、途中で別の走行や別の車線へ乗り移らない（車・日差し・車線が途中で変わらない）。
    端から lead m 以内を通らない、遠回り（直線の ratio 倍より長い）、撮影が途切れている、のどれかなら None。
    返すのは (もう一方の端との近さ [m], 途中のパノラマ)。並びは常に始点 → 行き先。
    """
    L = math.hypot(bx, by)
    run = sorted((nd for nd in nodes if abs(nd[2] - t_ref) < SAME_RUN), key=lambda nd: nd[2])
    if len(run) < 3:
        return None
    i0 = min(range(len(run)), key=lambda i: abs(run[i][2] - t_ref))
    if abs(run[i0][2] - t_ref) > 1.0:
        return None
    at_end = math.hypot(run[i0][0] - bx, run[i0][1] - by) < math.hypot(run[i0][0], run[i0][1])
    gx, gy = (0.0, 0.0) if at_end else (bx, by)         # たどって着きたい端
    best = None
    for step in (1, -1):
        chain, total, i = [run[i0]], 0.0, i0
        near = (math.hypot(run[i0][0] - gx, run[i0][1] - gy), 0)
        while 0 <= i + step < len(run):
            a, b = run[i], run[i + step]
            d = math.hypot(b[0] - a[0], b[1] - a[1])
            if d > 16.0:                                 # 撮影が途切れている
                break
            i += step
            total += d
            if total > max(L * ratio, L + 25.0):
                break
            chain.append(b)
            g = math.hypot(b[0] - gx, b[1] - gy)
            if g < near[0]:
                near = (g, len(chain) - 1)
        if near[0] <= lead and (best is None or near[0] < best[0]):
            best = (near[0], chain[:near[1] + 1])
    if best is None:
        return None
    chain = best[1][::-1] if at_end else best[1]
    ux, uy = bx / L, by / L
    # 端のすぐ横や後ろの 1 枚は使わない（動き出しと到着で横へ寄り道する）
    along = [nd[0] * ux + nd[1] * uy for nd in chain]
    chain = [nd for nd, a in zip(chain, along) if 3.0 < a < L - 3.0 or (math.hypot(nd[0], nd[1]) > 14 and math.hypot(nd[0] - bx, nd[1] - by) > 14)]
    cum, px, py, pos = 0.0, 0.0, 0.0, []
    for nd in chain:
        cum += math.hypot(nd[0] - px, nd[1] - py); px, py = nd[0], nd[1]
        pos.append(cum)
    total = cum + math.hypot(bx - px, by - py)
    if total > max(L * ratio, L + 25.0):
        return None
    out, last = [], 0.0
    for nd, c in zip(chain, pos):
        if nd[3].id in exclude or c - last < spacing_at(c, total) - CAPTURE_STEP / 2 or total - c < SPACING_END - 0.5:
            continue
        out.append(dict(summary(nd[3]), along=float(c)))
        last = c
    return (best[0], _limit_even(out, MAX_WAYPOINTS)) if out else None


def path_panos(lat0, lon0, lat1, lon1, prefer_t=None, exclude=(), spacing=None, width=6.0, dest_t=None):
    """2 点を結ぶ道路・撮影軌跡に沿ったパノラマを、約 spacing m おきに返す。

    近傍パノラマ間の距離グラフ上で Dijkstra 最短経路（同じ撮影日を優先）を求め、
    曲がり角は残しつつ spacing おきに間引く。つながらない場合のみ直線近傍にフォールバック。
    """
    lat_c, lon_c = (lat0 + lat1) / 2, (lon0 + lon1) / 2
    k = 111320.0 * math.cos(math.radians(lat_c))
    bx, by = (lon1 - lon0) * k, (lat1 - lat0) * 111320.0
    L = math.hypot(bx, by)
    if L < 1:
        return []
    # 途中のパノラマの間隔: Apple と同じく、ゆっくり動く両端（加速と減速）は細かく、速く進む中ほどは粗く。
    # 両端は SPACING_END m、端から SPACING_RAMP m かけて中ほどの間隔（経路長 / 7、10〜20 m）へ
    fixed = spacing
    mid_sp = min(SPACING_MID[1], max(SPACING_MID[0], L / 7.0))
    def spacing_at(a, total):
        if fixed is not None:
            return fixed
        e = min(a, total - a)
        t = min(1.0, max(0.0, e / SPACING_RAMP)); t = t * t * (3 - 2 * t)
        return SPACING_END + (mid_sp - SPACING_END) * t
    spacing = fixed if fixed is not None else mid_sp      # 直線近傍へのフォールバック用
    ux, uy = bx / L, by / L
    search_r = min(220.0, L / 2 + 35.0)

    nodes = []       # (x, y, t, pano, same_run, same_day)
    seen_ids = set()
    linear_cands = []
    for t in tiles_around(lat_c, lon_c, search_r):
        if not t.panos:
            continue
        x = (t.lon - lon0) * k
        y = (t.lat - lat0) * 111320.0
        dist_c = np.hypot(x - bx / 2, y - by / 2)
        along = x * ux + y * uy
        across = np.abs(-x * uy + y * ux)
        for i in np.flatnonzero((along > 2) & (along < L - 2) & (across < width)):
            if t.panos[i].id not in exclude:
                linear_cands.append((along[i], across[i], t.t[i], t.panos[i]))
        for i in np.flatnonzero(dist_c <= search_r):
            q = t.panos[i]
            if q.id in seen_ids:
                continue
            seen_ids.add(q.id)
            same_run = True if prefer_t is None else (abs(t.t[i] - prefer_t) < SAME_RUN)
            same_day = True if prefer_t is None else (abs(t.t[i] - prefer_t) < SAME_DAY)
            nodes.append((float(x[i]), float(y[i]), float(t.t[i]), q, same_run, same_day))

    # まず 1 回の走行だけで行けるか: 行き先を撮った走行 → いまの場所を撮った走行（Apple も行き先の走行をたどる）。
    # 始点（行き先）から離れた車線を走った走行より、近くを通った走行を選ぶ
    runs = [r for t_ref in (dest_t, prefer_t) if t_ref is not None
            and (r := _run_path(nodes, bx, by, t_ref, spacing_at, exclude)) is not None]
    if runs:
        return (runs[0] if len(runs) == 1 or runs[0][0] <= runs[1][0] + 6.0 else runs[1])[1]

    def _cap_nodes(sub):
        if len(sub) <= 800:
            return sub
        grid = {}
        for nd in sub:
            gx, gy = round(nd[0] / 4.0), round(nd[1] / 4.0)
            key = (gx, gy)
            cur = grid.get(key)
            if cur is None or (nd[4], nd[5], nd[2]) > (cur[4], cur[5], cur[2]):
                grid[key] = nd
        capped = list(grid.values())
        if len(capped) > 800:
            # 残すのは 2 点を結ぶ線に近いもの（中点に近いものを残すと、両端の細かいパノラマが消える）
            def seg_dist(nd):
                t = max(0.0, min(1.0, (nd[0] * bx + nd[1] * by) / (L * L)))
                return math.hypot(nd[0] - bx * t, nd[1] - by * t)
            capped.sort(key=lambda nd: (not nd[4], not nd[5], seg_dist(nd)))
            capped = capped[:800]
        return capped

    def _solve_graph(sub_nodes, max_dist_ratio=None):
        sub_nodes = _cap_nodes(sub_nodes)
        n = len(sub_nodes)
        if n < 2:
            return None
        coords = np.array([(nd[0], nd[1]) for nd in sub_nodes], dtype=np.float64)
        d_start = np.hypot(coords[:, 0], coords[:, 1])
        d_end = np.hypot(coords[:, 0] - bx, coords[:, 1] - by)
        if float(d_start.min()) > 25.0 or float(d_end.min()) > 25.0:
            return None
        node_pen = lambda idx: 1.0 if sub_nodes[idx][4] else (10.0 if sub_nodes[idx][5] else 30.0)
        diff = coords[:, None, :] - coords[None, :, :]
        D = np.hypot(diff[:, :, 0], diff[:, :, 1])
        # 標高が大きく違う 2 枚はつながない（高架の上の道や地下のトンネルへ経路が乗り移らないように）
        alts = np.array([np.nan if (a := pano_alt(nd[3])) is None else a for nd in sub_nodes])
        dAlt = np.abs(alts[:, None] - alts[None, :])
        D = np.where(np.nan_to_num(dAlt, nan=0.0) > 3.0 + 0.12 * D, np.inf, D)

        S, T = n, n + 1
        adj = [[] for _ in range(n + 2)]
        max_edge = 26.0
        for i in range(n):
            nbrs = np.flatnonzero((D[i] > 0.05) & (D[i] <= max_edge))
            for j in nbrs:
                j = int(j)
                if j <= i:
                    continue
                dist = float(D[i, j])
                long_pen = 1.0 if dist <= 16.0 else 2.5
                time_pen = 1.0 if (sub_nodes[i][4] and sub_nodes[j][4]) else (10.0 if (sub_nodes[i][5] and sub_nodes[j][5]) else 30.0)
                # 連続して撮った 2 枚（5 秒以内）を強く優先し、同じ通りを別の周回で撮った物（10 秒以上離れた撮影）へ
                # 乗り移るのは強く避ける。乗り移ると途中の 1 枚だけ車や人が入れ替わって見える
                dt_ij = abs(sub_nodes[i][2] - sub_nodes[j][2])
                seq_pen = 0.6 if dt_ij < 5.0 else (1.0 if dt_ij < 10.0 else 8.0)
                w = (dist ** 2.2) * long_pen * time_pen * seq_pen
                adj[i].append((j, w, dist))
                adj[j].append((i, w, dist))

        min_s = float(d_start.min())
        start_cands = np.flatnonzero(d_start <= min(25.0, min_s + 4.0))
        if not len(start_cands):
            start_cands = np.argsort(d_start)[:2]
        for i in start_cands:
            i = int(i)
            dist = float(d_start[i])
            adj[S].append((i, (dist ** 2.2) * node_pen(i), dist))

        min_e = float(d_end.min())
        end_cands = np.flatnonzero(d_end <= min(25.0, min_e + 4.0))
        if not len(end_cands):
            end_cands = np.argsort(d_end)[:2]
        for i in end_cands:
            i = int(i)
            dist = float(d_end[i])
            adj[i].append((T, (dist ** 2.2) * node_pen(i), dist))

        dist_map = [math.inf] * (n + 2)
        prev = [-1] * (n + 2)
        dist_map[S] = 0.0
        pq = [(0.0, S)]
        while pq:
            cost, u = heapq.heappop(pq)
            if cost > dist_map[u]:
                continue
            if u == T:
                break
            for v, w, _ in adj[u]:
                nc = cost + w
                if nc < dist_map[v]:
                    dist_map[v] = nc
                    prev[v] = u
                    heapq.heappush(pq, (nc, v))

        if prev[T] == -1:
            return None
        path_idx = []
        cur = prev[T]
        while cur != S and cur != -1:
            path_idx.append(cur)
            cur = prev[cur]
        path_idx.reverse()

        out = []
        last_x, last_y = 0.0, 0.0
        cum_along = 0.0
        px, py = 0.0, 0.0
        cos_corner = math.cos(math.radians(25.0))
        # 経路の全長（間隔を両端からの距離で決めるため、先に求める）
        path_len, qx, qy = 0.0, 0.0, 0.0
        for ni in path_idx:
            path_len += math.hypot(sub_nodes[ni][0] - qx, sub_nodes[ni][1] - qy); qx, qy = sub_nodes[ni][0], sub_nodes[ni][1]
        path_len += math.hypot(bx - qx, by - qy)
        for idx_pos, ni in enumerate(path_idx):
            nx, ny, _, q, _, _ = sub_nodes[ni]
            cum_along += math.hypot(nx - px, ny - py)
            px, py = nx, ny
            if q.id in exclude or d_start[ni] <= 1.5 or d_end[ni] <= 1.5:
                continue
            is_corner = False
            if 0 < idx_pos < len(path_idx) - 1:
                ax, ay = sub_nodes[path_idx[idx_pos - 1]][0], sub_nodes[path_idx[idx_pos - 1]][1]
                cx, cy = sub_nodes[path_idx[idx_pos + 1]][0], sub_nodes[path_idx[idx_pos + 1]][1]
                v1x, v1y = nx - ax, ny - ay
                v2x, v2y = cx - nx, cy - ny
                l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
                if l1 > 0.5 and l2 > 0.5 and (v1x * v2x + v1y * v2y) / (l1 * l2) < cos_corner:
                    is_corner = True
            step_d = math.hypot(nx - last_x, ny - last_y)
            if step_d >= spacing_at(cum_along, path_len) or (is_corner and step_d >= 1.5):
                out.append(dict(summary(q), along=float(cum_along)))
                last_x, last_y = nx, ny
        total_len = cum_along + math.hypot(bx - px, by - py)
        if max_dist_ratio is not None and total_len > max(L * max_dist_ratio, L + 35.0):
            return None
        return (True, _limit_even(_drop_detours(out, prefer_t), MAX_WAYPOINTS))

    if prefer_t is not None:
        same_run_nodes = [nd for nd in nodes if nd[4]]
        res = _solve_graph(same_run_nodes, max_dist_ratio=1.45)
        if res is not None:
            return res[1]
        same_day_nodes = [nd for nd in nodes if nd[5]]
        res = _solve_graph(same_day_nodes, max_dist_ratio=1.55)
        if res is not None:
            return res[1]

    res = _solve_graph(nodes)
    if res is not None and res[1]:
        return res[1]

    return _fallback_linear_path(linear_cands, L, prefer_t, spacing)


def coverage_lines(x, y):
    """被覆タイル 1 枚の撮影の線。同じ走行（時刻が 4 秒以内、25 m 以内）で続くものをつなぐ。

    {"car": [[lat, lon, lat, lon, ...], ...], "backpack": [...]}。1 枚だけの線は点として描く。
    """
    path = os.path.join(CACHE, f"cov_{x}_{y}.json")
    with keyed_lock(path):
        if os.path.exists(path) and time.time() - os.path.getmtime(path) < 86400:
            return open(path, "rb").read()
        from streetlevel.lookaround import get_coverage_tile
        panos = get_coverage_tile(x, y, session=http_session()).panos
        panos = sorted((p for p in panos if p.date), key=lambda p: p.date.timestamp())
        out = {"car": [], "backpack": []}
        line, prev = [], None
        for p in panos + [None]:
            if prev is not None and p is not None:
                dt = p.date.timestamp() - prev.date.timestamp()
                dn = (p.lat - prev.lat) * 111320.0
                de = (p.lon - prev.lon) * 111320.0 * math.cos(math.radians(p.lat))
                joined = dt < 4.0 and math.hypot(dn, de) < 25.0 and p.coverage_type == prev.coverage_type
            else:
                joined = False
            if not joined and line:
                kind = "backpack" if prev.coverage_type and prev.coverage_type.name == "BACKPACK" else "car"
                out[kind].append(line)
                line = []
            if p is not None:
                line += [round(p.lat, 6), round(p.lon, 6)]
            prev = p
        data = json.dumps(out, separators=(",", ":")).encode()
        open(path + ".tmp", "wb").write(data)
        os.replace(path + ".tmp", path)
        return data


def face_jpeg(pid, bid, face, zoom):
    face_i, zoom_i = int(face), int(zoom)
    path = face_path(pid, bid, face_i, zoom_i)
    with keyed_lock(path):
        if not os.path.exists(path):
            from PIL import Image
            ensure_heif()
            heic = None
            if zoom_i == 7:
                try:
                    imgs = lm.face_images(mt7(pid, bid, need_images=True))
                    if 0 <= face_i < len(imgs):
                        heic = imgs[face_i]
                except Exception:  # noqa: BLE001
                    heic = None
            if heic is None:
                from streetlevel.lookaround import get_panorama_face
                for delay in (0.15, 0.4, None):
                    try:
                        heic = get_panorama_face((pid, bid), face_i, zoom_i, auth(), session=http_session())
                        break
                    except Exception:  # noqa: BLE001
                        reset_http_session()
                        if delay is None:
                            raise
                        time.sleep(delay)
            img = Image.open(io.BytesIO(heic)).convert("RGB")
            img.save(path + ".tmp", "JPEG", quality=88)
            os.replace(path + ".tmp", path)
        return open(path, "rb").read()


# ---- HTTP ----------------------------------------------------------------

class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def end_headers(self):
        # 画面のファイル（app.js など）は毎回更新を確かめさせる（古い app.js と新しい index.html が混ざると動かない）
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_bytes(self, body, ctype, cache=True):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "max-age=86400" if cache else "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlparse(self.path)
        if not url.path.startswith("/api/"):
            return super().do_GET()
        try:
            self.api(url)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass                                       # ブラウザが途中でやめた（ページの再読み込みなど）。返す相手がいない
        except Exception as ex:                       # noqa: BLE001
            traceback.print_exc()
            try:
                self.send_json({"error": f"{type(ex).__name__}: {ex}"}, 502)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                pass

    def api(self, url):
        q = {k: v[0] for k, v in parse_qs(url.query).items()}
        if url.path == "/api/nearest":
            p = nearest(float(q["lat"]), float(q["lon"]), float(q.get("radius", 60)),
                        float(q["t"]) if "t" in q else None, int(q["exclude"]) if "exclude" in q else None,
                        float(q["alt"]) if "alt" in q else None)
            if p is not None and q.get("warm") == "1":
                # 画面を押した移動: ブラウザが次に /api/travel を頼むより先に、Apple へ取りに行っておく
                _prefetch_pool.submit(warm_pano, p.id, p.build_id, float(q["yaw"]) if "yaw" in q else None,
                                      q.get("wt") == "1")
            return self.send_json(summary(p) if p else {"error": "この近くに Look Around はありません"},
                                  200 if p or q.get("warm") == "1" else 404)   # 下準備（warm）は無くても 200

        m = re.fullmatch(r"/api/pano/(\d+)/(\d+)", url.path)
        if m:
            pid, bid = int(m[1]), int(m[2])
            g = pano_geometry(pid, bid)
            p = find_pano(pid)
            if p is None:                              # 直接開いたとき: 位置のタイルから探す
                tiles_around(g["lat"], g["lon"], 1.0)
                p = find_pano(pid)
            if p is not None:
                g["pano"] = summary(p)
                g["neighbors"], g["dates"] = neighbors(p)
            else:
                g["pano"] = {"id": str(pid), "build_id": bid, "lat": g["lat"], "lon": g["lon"], "alt": g["alt"]}
                g["neighbors"], g["dates"] = [], []
            return self.send_json(g)

        m = re.fullmatch(r"/api/mesh/(\d+)/(\d+)\.bin", url.path)
        if m:
            return self.send_bytes(pano_mesh(int(m[1]), int(m[2]), q.get("all") == "1", q.get("wt") == "1"),
                                   "application/octet-stream")

        m = re.fullmatch(r"/api/travel/(\d+)/(\d+)", url.path)
        if m:
            yaw = float(q["yaw"]) if "yaw" in q else None
            full = q.get("full") == "1"
            return self.send_bytes(travel_bundle(int(m[1]), int(m[2]), yaw, q.get("all") == "1", q.get("wt") == "1", full=full),
                                   "application/octet-stream", cache=not full)

        if url.path == "/api/warm":
            # 止まっている間の下準備: 周りの被覆タイル（/api/path や /api/nearest がすぐ答えられるように）
            lat, lon, r = float(q["lat"]), float(q["lon"]), min(300.0, float(q.get("r", 200)))
            _prefetch_pool.submit(tiles_around, lat, lon, r)
            return self.send_json({"ok": True})

        if url.path == "/api/path":
            ex = {int(q["from"]), int(q["to"])} if "from" in q and "to" in q else set()
            res = path_panos(float(q["lat0"]), float(q["lon0"]), float(q["lat1"]), float(q["lon1"]),
                             float(q["t"]) if "t" in q else None, ex,
                             dest_t=float(q["t1"]) if "t1" in q else None)
            if res:
                prefetch_travel(res, q.get("all") == "1", q.get("wt") == "1", float(q["yaw"]) if "yaw" in q else None)
            return self.send_json(res)

        m = re.fullmatch(r"/api/coverage/(\d+)/(\d+)", url.path)
        if m:
            return self.send_bytes(coverage_lines(int(m[1]), int(m[2])), "application/json")

        m = re.fullmatch(r"/api/faces/(\d+)/(\d+)", url.path)
        if m:
            faces = [int(x) for x in q.get("f", "").split(",") if x.strip().isdigit() and int(x) < 6]
            return self.send_bytes(faces_bundle(int(m[1]), int(m[2]), faces, int(q.get("z", 3))),
                                   "application/octet-stream")

        m = re.fullmatch(r"/api/face/(\d+)/(\d+)/([0-5])/([0-7])\.jpg", url.path)
        if m:
            return self.send_bytes(face_jpeg(int(m[1]), int(m[2]), int(m[3]), m[4]), "image/jpeg")

        self.send_json({"error": "not found"}, 404)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", 8780))
    handler = partial(Handler, directory=STATIC)
    # メッシュを組むプロセスを先に起こしておく（起動と読み込みに 3 秒ほどかかり、最初の移動が遅れるため）
    pool = mesh_pool()
    for _ in range(pool._max_workers):
        pool.submit(_warm_worker)
    print(f"http://localhost:{port}/", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), handler).serve_forever()


if __name__ == "__main__":
    main()
