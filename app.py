"""轻量音乐站：搜索 / 收藏 / 首次播放落盘缓存 / 本地文件播放。

音源层：本机 9527 端口的音云（Yinyun）API —— 多平台聚合（酷我/酷狗/QQ/网易云）
业务层：本服务负责歌单、收藏、按需下载到磁盘、Range 流式播放
"""

from __future__ import annotations

import asyncio
import contextvars
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path
from typing import AsyncIterator, Optional

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

import playlist_import as plimport

BASE = Path(os.getenv("MUSIC_HOME", "/opt/music"))
CACHE_DIR = BASE / "cache"
COVER_DIR = BASE / "covers"
DB_PATH = BASE / "music.db"
STATIC_DIR = Path(__file__).resolve().parent / "static"

# 音源服务（音云）
YY_BASE = os.getenv("YINYUN_BASE", "http://127.0.0.1:9527").rstrip("/")
YY_USER = os.getenv("YINYUN_USER", "admin")
YY_PASS = os.getenv("YINYUN_PASS", "password")

SEARCH_SOURCES = ("kw", "mg", "kg", "tx", "wy")
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

for d in (BASE, CACHE_DIR, COVER_DIR):
    d.mkdir(parents=True, exist_ok=True)

_locks: dict[str, asyncio.Lock] = {}
# 首次播放下载进度：song_id -> {written, total, attempt, phase, started}
# 单 worker 进程内状态，前端轮询 /download-progress 显示百分比和已等待时间
_download_progress: dict[str, dict] = {}
# 预下载：用户 prepare 进行中计数（>0 时后台让路）、失败退避、队列状态
_user_prepare_active = 0
# 在途用户 prepare 任务：(song_id, 前端令牌) -> Task。Apache 反代下断开检测不可靠，
# 前端快速切歌时显式调 prepare-cancel 按令牌取消，只取消自己那次请求
_prepare_tasks: dict[tuple[str, str], asyncio.Task] = {}
_prefetch_backoff: dict[str, float] = {}
_prefetch_fail_count: dict[str, int] = {}  # 连续失败次数（内存，重启重置）
_prefetch_state = {"queue": 0, "done": 0, "failed": 0, "current": "", "last_scan": 0}
_background_ctx: contextvars.ContextVar[bool] = contextvars.ContextVar("bg", default=False)
_client: Optional[httpx.AsyncClient] = None
_yy_token: dict = {"value": None, "ts": 0.0}


# --------------------------------------------------------------------------
# 数据库
# --------------------------------------------------------------------------
def db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    return conn


SCHEMA = """
CREATE TABLE IF NOT EXISTS songs (
    id          TEXT PRIMARY KEY,
    source      TEXT NOT NULL DEFAULT '',
    name        TEXT NOT NULL DEFAULT '',
    artists     TEXT NOT NULL DEFAULT '',
    album       TEXT NOT NULL DEFAULT '',
    cover       TEXT NOT NULL DEFAULT '',
    duration    INTEGER NOT NULL DEFAULT 0,
    track_json  TEXT NOT NULL DEFAULT '',
    file_name   TEXT,
    file_size   INTEGER NOT NULL DEFAULT 0,
    bitrate     INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL DEFAULT 0,
    last_played INTEGER NOT NULL DEFAULT 0,
    flac_tried_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS favorites (
    song_id  TEXT NOT NULL,
    owner    TEXT NOT NULL DEFAULT 'default',
    added_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (song_id, owner)
);
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_songs_last_played ON songs(last_played);

-- 用户表：现在只有 default 一个，接入登录后直接往这里加
CREATE TABLE IF NOT EXISTS users (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0
);

-- 导入的歌单。owner 预留给多用户：将来每个用户只看自己的歌单
CREATE TABLE IF NOT EXISTS playlists (
    id          TEXT PRIMARY KEY,
    owner       TEXT NOT NULL DEFAULT 'default',
    title       TEXT NOT NULL DEFAULT '',
    subtitle    TEXT NOT NULL DEFAULT '',
    platform    TEXT NOT NULL DEFAULT '',
    source_url  TEXT NOT NULL DEFAULT '',
    source_id   TEXT NOT NULL DEFAULT '',
    cover       TEXT NOT NULL DEFAULT '',
    track_count INTEGER NOT NULL DEFAULT 0,
    matched     INTEGER NOT NULL DEFAULT 0,
    status      TEXT NOT NULL DEFAULT 'matching',
    error       TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_playlists_owner ON playlists(owner, created_at);

-- 歌单曲目。song_id 为空 = 还没匹配到音源（可以重试）
CREATE TABLE IF NOT EXISTS playlist_items (
    playlist_id TEXT NOT NULL,
    pos         INTEGER NOT NULL,
    song_id     TEXT NOT NULL DEFAULT '',
    title       TEXT NOT NULL DEFAULT '',
    artists     TEXT NOT NULL DEFAULT '',
    album       TEXT NOT NULL DEFAULT '',
    duration    INTEGER NOT NULL DEFAULT 0,
    extra       TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (playlist_id, pos)
);
CREATE INDEX IF NOT EXISTS idx_playlist_items_song ON playlist_items(song_id);
"""

DEFAULT_SETTINGS = {
    "cache_limit_mb": "6144",
    "quality": "flac",
}


def init_db() -> None:
    with db() as conn:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(songs)")}
        if cols and "track_json" not in cols:
            conn.execute("DROP TABLE IF EXISTS songs")
            conn.execute("DROP TABLE IF EXISTS favorites")
        conn.executescript(SCHEMA)
        scols = {r[1] for r in conn.execute("PRAGMA table_info(songs)")}
        if "flac_tried_at" not in scols:
            conn.execute(
                "ALTER TABLE songs ADD COLUMN flac_tried_at INTEGER NOT NULL DEFAULT 0")

        # favorites 从「song_id 单主键」升级到「(song_id, owner) 复合主键」，
        # 为将来的多用户做准备；老数据全部归到 default 名下。
        fcols = {r[1] for r in conn.execute("PRAGMA table_info(favorites)")}
        if "owner" not in fcols:
            conn.execute(
                "CREATE TABLE favorites_v2 ("
                " song_id TEXT NOT NULL, owner TEXT NOT NULL DEFAULT 'default',"
                " added_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(song_id, owner))"
            )
            conn.execute(
                "INSERT OR IGNORE INTO favorites_v2(song_id, owner, added_at) "
                "SELECT song_id, 'default', added_at FROM favorites"
            )
            conn.execute("DROP TABLE favorites")
            conn.execute("ALTER TABLE favorites_v2 RENAME TO favorites")

        conn.execute(
            "INSERT OR IGNORE INTO users(id, name, created_at) VALUES('default','本站用户',?)",
            (int(time.time()),),
        )
        # 多用户迁移：users 加账号列；老数据 owner='default' 即管理员账号本体，
        # 管理员首次注册时认领这个 id，收藏/歌单不用搬家。
        ucols = {r[1] for r in conn.execute("PRAGMA table_info(users)")}
        for col, ddl in (
            ("username", "TEXT NOT NULL DEFAULT ''"),
            ("username_key", "TEXT NOT NULL DEFAULT ''"),
            ("password_hash", "TEXT NOT NULL DEFAULT ''"),
            ("role", "TEXT NOT NULL DEFAULT 'user'"),
            ("disabled", "INTEGER NOT NULL DEFAULT 0"),
        ):
            if col not in ucols:
                conn.execute(f"ALTER TABLE users ADD COLUMN {col} {ddl}")
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_key "
            "ON users(username_key) WHERE username_key<>''"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS sessions ("
            " token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,"
            " created_at INTEGER NOT NULL DEFAULT 0,"
            " expires_at INTEGER NOT NULL DEFAULT 0)"
        )
        conn.execute(
            "CREATE TABLE IF NOT EXISTS play_history ("
            " user_id TEXT NOT NULL, song_id TEXT NOT NULL,"
            " played_at INTEGER NOT NULL DEFAULT 0,"
            " PRIMARY KEY (user_id, song_id))"
        )
        # 老的全局最近播放迁移给 default（管理员）
        conn.execute(
            "INSERT OR IGNORE INTO play_history(user_id, song_id, played_at) "
            "SELECT 'default', id, last_played FROM songs WHERE last_played > 0"
        )
        # 管理员认领码 + 注册邀请码：首次启动生成，存在 settings；
        # 认领码只通过服务器日志/管理员交付，认领后失效。
        for key in ("admin_claim_code", "invite_code"):
            row = conn.execute(
                "SELECT value FROM settings WHERE key=?", (key,)
            ).fetchone()
            if not row or not row[0]:
                code = secrets.token_urlsafe(9)
                conn.execute(
                    "INSERT INTO settings(key, value) VALUES(?,?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (key, code),
                )
                if key == "admin_claim_code":
                    print(f"[auth] 管理员认领码: {code}", flush=True)
        # 上次进程被中断的导入任务标成可重试，别永远卡在「匹配中」
        conn.execute(
            "UPDATE playlists SET status='partial', updated_at=? WHERE status='matching'",
            (int(time.time()),),
        )


SESSION_COOKIE = "ting_session"
SESSION_DAYS = 30
_auth_attempts: dict[str, list[float]] = {}


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 200_000)
    return f"pbkdf2$200000${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _algo, rounds, salt_hex, dk_hex = stored.split("$")
        dk = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), bytes.fromhex(salt_hex), int(rounds)
        )
        return secrets.compare_digest(dk.hex(), dk_hex)
    except (ValueError, AttributeError):
        return False


def current_user(request: Request) -> Optional[dict]:
    """从会话 Cookie 解析当前用户；游客返回 None。"""
    token = request.cookies.get(SESSION_COOKIE, "")
    if not token:
        return None
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    with db() as conn:
        row = conn.execute(
            "SELECT u.id, u.username, u.role, u.disabled FROM sessions s "
            "JOIN users u ON u.id = s.user_id "
            "WHERE s.token_hash=? AND s.expires_at > ?",
            (token_hash, int(time.time())),
        ).fetchone()
    if not row or row["disabled"]:
        return None
    return dict(row)


def require_user(request: Request) -> dict:
    user = current_user(request)
    if not user:
        raise HTTPException(401, "请先登录")
    return user


def require_admin(request: Request) -> dict:
    user = require_user(request)
    if user["role"] != "admin":
        raise HTTPException(403, "只有管理员可以操作")
    return user


def current_owner(request: Request) -> Optional[str]:
    user = current_user(request)
    return user["id"] if user else None


def auth_rate_limit(key: str) -> None:
    now = time.time()
    hits = [x for x in _auth_attempts.get(key, []) if now - x < 600]
    if len(hits) >= 10:
        raise HTTPException(429, "尝试太频繁，请 10 分钟后再试")
    hits.append(now)
    _auth_attempts[key] = hits


def make_session(user_id: str) -> str:
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    with db() as conn:
        conn.execute(
            "INSERT INTO sessions(token_hash, user_id, created_at, expires_at) "
            "VALUES(?,?,?,?)",
            (hashlib.sha256(token.encode()).hexdigest(), user_id, now,
             now + SESSION_DAYS * 86400),
        )
    return token


def session_response(payload: dict, token: str) -> JSONResponse:
    resp = JSONResponse(payload)
    resp.set_cookie(
        SESSION_COOKIE, token, max_age=SESSION_DAYS * 86400,
        httponly=True, secure=True, samesite="lax", path="/",
    )
    return resp


def public_user(user: Optional[dict]) -> Optional[dict]:
    if not user:
        return None
    return {"id": user["id"], "username": user["username"], "role": user["role"]}


def get_setting(key: str) -> str:
    with db() as conn:
        row = conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return row["value"] if row else DEFAULT_SETTINGS.get(key, "")


def set_setting(key: str, value: str) -> None:
    with db() as conn:
        conn.execute(
            "INSERT INTO settings(key, value) VALUES(?,?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, value),
        )


def upsert_song(meta: dict) -> None:
    # 音源偶尔会给出 null / 数字类型的字段，统一成字符串，避免 NOT NULL 约束炸掉整个接口
    row = {
        "id": str(meta.get("id") or ""),
        "source": str(meta.get("source") or ""),
        "name": str(meta.get("name") or ""),
        "artists": str(meta.get("artists") or ""),
        "album": str(meta.get("album") or ""),
        "cover": str(meta.get("cover") or ""),
        "duration": int(meta.get("duration") or 0),
        "track_json": meta.get("track_json") or "",
    }
    if not row["id"]:
        return
    with db() as conn:
        conn.execute(
            """
            INSERT INTO songs(id, source, name, artists, album, cover, duration, track_json)
            VALUES(:id, :source, :name, :artists, :album, :cover, :duration, :track_json)
            ON CONFLICT(id) DO UPDATE SET
                source=excluded.source,
                name=excluded.name,
                artists=excluded.artists,
                album=excluded.album,
                cover=COALESCE(NULLIF(excluded.cover,''), songs.cover),
                duration=excluded.duration,
                track_json=CASE WHEN excluded.track_json<>'' THEN excluded.track_json ELSE songs.track_json END
            """,
            row,
        )


def song_row(song_id: str) -> Optional[dict]:
    with db() as conn:
        row = conn.execute("SELECT * FROM songs WHERE id=?", (song_id,)).fetchone()
    return dict(row) if row else None


def mark_played(song_id: str) -> None:
    with db() as conn:
        conn.execute("UPDATE songs SET last_played=? WHERE id=?", (int(time.time()), song_id))


# --------------------------------------------------------------------------
# 音源客户端（音云 API）
# --------------------------------------------------------------------------
async def get_client() -> httpx.AsyncClient:
    global _client
    if _client is None or _client.is_closed:
        _client = httpx.AsyncClient(
            timeout=httpx.Timeout(90.0, connect=10.0),
            headers={"User-Agent": UA, "Accept": "*/*"},
            follow_redirects=True,
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
        )
    return _client


async def yy_login(force: bool = False) -> str:
    tok = _yy_token["value"]
    if tok and not force and time.time() - _yy_token["ts"] < 1800:
        return tok
    client = await get_client()
    try:
        r = await client.post(
            f"{YY_BASE}/api/v1/player/user/login",
            json={"username": YY_USER, "password": YY_PASS},
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"音源服务不可用：{exc}") from exc
    if r.status_code != 200:
        raise HTTPException(502, f"音源登录失败 {r.status_code}")
    tok = r.json().get("token")
    if not tok:
        raise HTTPException(502, "音源登录未返回 token")
    _yy_token.update(value=tok, ts=time.time())
    return tok


async def yy_call(method: str, path: str, *, params: dict | None = None,
                  payload: dict | None = None, retry: bool = True,
                  timeout: float | None = None) -> dict:
    client = await get_client()
    tok = await yy_login()
    kwargs = {"params": params, "json": payload,
              "headers": {"x-user-token": tok, "Content-Type": "application/json"}}
    if timeout:
        kwargs["timeout"] = timeout
    try:
        r = await client.request(method, f"{YY_BASE}{path}", **kwargs)
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"音源请求失败：{exc}") from exc
    if r.status_code in (401, 403) and retry:
        await yy_login(force=True)
        return await yy_call(method, path, params=params, payload=payload,
                             retry=False, timeout=timeout)
    if r.status_code >= 400:
        detail = ""
        try:
            detail = (r.json().get("error") or {}).get("message", "")
        except ValueError:
            detail = r.text[:120]
        raise HTTPException(r.status_code if r.status_code < 500 else 502,
                            detail or f"音源错误 {r.status_code}")
    try:
        return r.json()
    except ValueError as exc:
        raise HTTPException(502, "音源返回非 JSON") from exc


def parse_duration(value) -> int:
    """'04:29' / 269 -> 毫秒"""
    if isinstance(value, (int, float)) and value:
        return int(value * 1000) if value < 3600 else int(value)
    if isinstance(value, str):
        try:
            secs = 0
            for p in value.split(":"):
                secs = secs * 60 + int(float(p))
            return secs * 1000
        except ValueError:
            return 0
    return 0


def parse_size(text) -> int:
    if not text:
        return 0
    s = str(text).strip().upper()
    num = "".join(ch for ch in s if ch.isdigit() or ch == ".")
    try:
        val = float(num)
    except ValueError:
        return 0
    if "K" in s:
        return int(val * 1024)
    if "M" in s:
        return int(val * 1024 * 1024)
    if "G" in s:
        return int(val * 1024 * 1024 * 1024)
    return int(val)


_ARTIST_FIXES = {"Joanh Baez": "Joan Baez"}


def clean_meta_text(s: str) -> str:
    """清洗聚合源脏数据：去首尾空白、开头的音符符号和重复空格，修已知拼写错误。"""
    s = re.sub(r"\s+", " ", str(s or "")).strip()
    s = re.sub(r"^[♪♫🎵🎶\s]+", "", s).strip()
    return _ARTIST_FIXES.get(s, s)


def map_item(item: dict) -> dict:
    raw = item.get("raw") or {}
    name = clean_meta_text(item.get("title") or raw.get("name") or "")
    artists = clean_meta_text(item.get("artist") or raw.get("singer") or "")
    # 歌手字段混入歌名（如「500 Miles Joan Baez」）时剥掉歌名前缀
    if name and artists.lower().startswith(name.lower()):
        artists = artists[len(name):].strip(" -·") or artists
    return {
        "id": str(item.get("id") or ""),
        "source": str(item.get("source") or raw.get("source") or ""),
        "name": name,
        "artists": artists,
        "album": clean_meta_text(item.get("album") or raw.get("albumName") or ""),
        "cover": str(item.get("artworkUrl") or raw.get("img") or ""),
        "duration": parse_duration(item.get("duration") or raw.get("interval")),
        "track_json": json.dumps(item, ensure_ascii=False),
    }


def _normalize_search_text(s: str) -> str:
    return re.sub(r"[\s\-_/\\|·・,，.。'’\"“”()（）\[\]【】&+]+", "", (s or "").lower())


def search_results_relevant(keyword: str, mapped: list) -> bool:
    """挡聚合源的热门兜底：搜乱码时咪咕会返回一整页热门歌冒充结果。

    短词（爵士/伤感等曲风心情搜索）字段里本来就不含关键词，直接放行；
    长词要求至少一首的歌名/歌手/专辑与关键词对得上，否则视为无结果，
    继续试下一个音源，全部对不上就返回空，让前端显示明确的空状态。
    """
    kw = _normalize_search_text(keyword)
    if len(kw) < 6:
        return True
    tokens = [t for t in (_normalize_search_text(p) for p in keyword.split()) if t]
    for m in mapped:
        combined = _normalize_search_text(
            f"{m.get('name', '')}{m.get('artists', '')}{m.get('album', '')}"
        )
        if kw in combined or (tokens and all(t in combined for t in tokens)):
            return True
    return False


async def search_songs(keyword: str, limit: int, page: int, source: str = "") -> dict:
    sources = (source,) if source else SEARCH_SOURCES
    last_error: Optional[Exception] = None
    saw_success = False
    for src in sources:
        try:
            data = await yy_call(
                "GET", "/api/v1/search",
                params={"query": keyword, "source": src, "limit": limit, "page": page},
            )
        except HTTPException as exc:
            last_error = exc
            continue
        saw_success = True
        block = data.get("data") or {}
        items = block.get("items") or []
        if items:
            mapped = [map_item(i) for i in items]
            mapped = [m for m in mapped if m["id"]]
            if not mapped:
                continue
            if not search_results_relevant(keyword, mapped):
                continue
            # 同一版本去重：歌名+歌手相同且时长接近的只留第一条，
            # Live/DJ 等时长差很多的版本保留
            seen: set = set()
            deduped = []
            for m in mapped:
                key = (
                    _normalize_search_text(m["name"]),
                    _normalize_search_text(m["artists"]),
                    round((m["duration"] or 0) / 10000),
                )
                if key in seen:
                    continue
                seen.add(key)
                deduped.append(m)
            mapped = deduped
            return {
                "songs": mapped,
                "total": block.get("total", len(items)),
                "page": block.get("page", page),
                "source": src,
            }
    # 有音源返回了但全是无关的热门兜底时，上面已 continue 掉；
    # 此时返回空结果（前端显示空状态），不要把热门列表冒充搜索结果。
    # 只有所有音源都报错且没有任何返回时才抛错。
    if last_error and not saw_success:
        raise last_error
    return {"songs": [], "total": 0, "page": page, "source": ""}


BR_BY_QUALITY = {"flac": 999000, "320k": 320000, "192k": 192000, "128k": 128000}
QUALITY_ORDER = ("flac", "320k", "192k", "128k")


def normalize_quality(quality) -> Optional[str]:
    """校验音质档位：合法返回规范值，None/非法返回 None（调用方回落全局设置）。"""
    if isinstance(quality, str):
        q = quality.strip().lower()
        if q in BR_BY_QUALITY:
            return q
    return None


def effective_quality(quality=None) -> str:
    """本次请求实际用的首选音质：传了合法值用它，否则用管理员全局设置。"""
    return (normalize_quality(quality)
            or normalize_quality(get_setting("quality")) or "flac")


def audio_format_from_file_name(file_name) -> str:
    """由缓存文件名扩展名推导实际格式（flac/mp3/ogg/m4a…），无扩展名返回空串。"""
    name = str(file_name or "").strip()
    if "." not in name:
        return ""
    return name.rsplit(".", 1)[-1].strip().lower()


def actual_bitrate(size: int, duration_ms: int, ext: str,
                   fallback: int = 0) -> int:
    """按实际文件算码率，不拿请求档位冒充实际音质。

    归档规则：flac 恒记 999000 无损标记（实际码率天然浮动，前端按
    format 判无损，不会被浮动误判降级）；有损按 体积×8/时长 估算，
    落在 128/192/320k 档位 ±12% 内归到该档（吸收标签/封面体积误差），
    档外（如 256k）记估算值取整到 k。无时长时回落 fallback（封顶 320k）。
    """
    ext = (ext or "").lower().lstrip(".")
    if ext == "flac":
        return 999000
    if size > 0 and duration_ms > 0:
        est = size * 8 * 1000 / duration_ms
        for tier in (128000, 192000, 320000):
            if abs(est - tier) <= tier * 0.12:
                return tier
        return int(round(est / 1000.0) * 1000)
    if 0 < fallback <= 320000:
        return int(fallback)
    return 320000


def cached_info(row: dict, path: Path) -> dict:
    """缓存命中返回实际 bitrate/format；旧记录码率标错时顺手修正 DB。"""
    size = path.stat().st_size
    fmt = audio_format_from_file_name(row.get("file_name"))
    bitrate = actual_bitrate(size, int(row.get("duration") or 0), fmt,
                             int(row.get("bitrate") or 0))
    if bitrate != int(row.get("bitrate") or 0):
        with db() as conn:
            conn.execute("UPDATE songs SET bitrate=?, file_size=? WHERE id=?",
                         (bitrate, size, row["id"]))
    return {"cached": True, "size": size, "bitrate": bitrate, "format": fmt}


# 直连取链兜底：聚合音源的公共后端经常抽风（410 / 长时间无响应），
# 用酷我 id 直连备用接口拿一个 128k 的 mp3，保证「点了就能放」。
DIRECT_KW_APIS = (
    "http://music.nxinxz.com/kw.php?id={rid}&br=320",
    "http://music.nxinxz.com/kw.php?id={rid}",
    "https://music.nxinxz.com/kw.php?id={rid}",
)
KW_ID_RE = re.compile(r"^kw_(\d+)$")

# 解析总预算 / 熔断：三源顺序解析时，前两源失败、第三源救回的慢路径
# 冷启动实测约 22s（咪咕官方直连），QQ 抽样 9–53s。旧的 4.5s+3.5s 分档
# 重启会把三源链从头重试并提前放弃，慢但能成功的歌被挡在门外。
# 现在给整条解析链一个总预算（上限不是延迟，快歌照常秒回）：
# 用户 25s 盖住冷启动实测，后台预下载不赶时间给 40s。
RESOLVE_BUDGET_USER = float(os.getenv("RESOLVE_BUDGET_USER", "25"))
RESOLVE_BUDGET_BG = float(os.getenv("RESOLVE_BUDGET_BG", "40"))
_YY_BREAKER = {"until": 0.0, "hits": 0}

def rlog(msg: str) -> None:
    """音源解析路径日志，systemd 里用 journalctl 就能看到。"""
    print(f"[resolve] {msg}", flush=True)


def yy_breaker_open() -> bool:
    return time.time() < _YY_BREAKER["until"]


def trip_yy_breaker(seconds: float = 25.0) -> None:
    if _background_ctx.get():
        return  # 后台预下载失败不熔断，不连累用户播放
    _YY_BREAKER["until"] = max(_YY_BREAKER["until"], time.time() + seconds)
    _YY_BREAKER["hits"] += 1


def clear_yy_breaker() -> None:
    """解析成功（哪怕很慢）说明音源活着，清熔断，不连累紧接着的请求。"""
    _YY_BREAKER["until"] = 0.0
    _YY_BREAKER["hits"] = 0


def normalize_text(text: str) -> str:
    return re.sub(r"[\s\-_·（）()\[\]【】/、,.!?！？:：'\"]+", "", text or "").lower()


def type_size(types: dict, quality: str) -> int:
    value = types.get(quality)
    if isinstance(value, dict):
        return parse_size(value.get("size"))
    return parse_size(value) if isinstance(value, str) else 0


def artist_tokens(text: str) -> list[str]:
    return [t for t in re.split(r"[、/&,，;；·\s]+", text or "") if t]


def track_matches(item: dict, name: str, artists: str) -> bool:
    title = normalize_text(item.get("title") or (item.get("raw") or {}).get("name", ""))
    want = normalize_text(name)
    if not title or not want:
        return False
    if want not in title:
        return False
    cand = normalize_text(item.get("artist") or (item.get("raw") or {}).get("singer", ""))
    full = normalize_text(artists)
    if full and cand and (full in cand or cand in full):
        return True
    toks = [normalize_text(t) for t in artist_tokens(artists)]
    # 单个短 token（如英文乐队名被空格切开的 "All"）太弱，要求至少两个 token 命中
    # 或 token 本身够长，避免误匹配同名翻唱
    hits = [t for t in toks if t and t in cand]
    return not toks or len(hits) >= 2 or any(len(t) >= 3 for t in hits)


async def yy_resolve_quiet(item: dict, quality: str,
                           timeout: float) -> tuple[Optional[str], str]:
    """单次解析，返回 (url, 状态)。状态 ok/empty/timeout/error，不抛异常。

    熔断不在这里触发：单档超时可能只是这档慢，整条链的成败由调用方
    按总预算判定（慢但最终成功不熔断，全超时/全错误才熔断）。
    空 url 多半是该音质没有（如无无损），服务有响应，不算故障。
    """
    try:
        data = await asyncio.wait_for(
            yy_call("POST", "/api/v1/tracks/resolve",
                    payload={"track": item, "quality": quality}, timeout=timeout),
            timeout + 0.5,
        )
    except asyncio.TimeoutError:
        return None, "timeout"
    except HTTPException:
        return None, "error"
    url = (data.get("data") or {}).get("url")
    return (url, "ok") if url else (None, "empty")


async def direct_kw_url(rid: str) -> Optional[str]:
    client = await get_client()
    for tpl in DIRECT_KW_APIS:
        try:
            r = await client.get(tpl.format(rid=rid), timeout=8.0,
                                 headers={"User-Agent": UA})
        except httpx.HTTPError:
            continue
        if r.status_code >= 400 or not r.content:
            continue
        try:
            data = r.json()
        except ValueError:
            continue
        url = (data.get("data") or {}).get("url") or data.get("url")
        if url:
            return url
    return None


# 同名不同版本的噪音词：出现这些说明不是原版
VERSION_NOISE = ("live", "dj", "remix", "伴奏", "纯音乐", "翻唱", "cover", "版", "片段",
                 "铃声", "remaster", "instrumental", "karaoke")

# 反查失败过的 rid（音源元数据会骗人，实际音频对不上时长）
_BAD_RIDS: dict[str, set[str]] = {}
_LAST_RID: dict[str, str] = {}


def title_score(title: str, want: str) -> Optional[tuple[int, int]]:
    """越小越像原版：(标题精确度, 版本噪音数)，不像就返回 None。

    双向比较很重要：歌单里的标题常带「歌手 - 」「官方MV」「4K修复」等赘余，
    音源里的标题反而更干净（就是「演员」两个字）。只做 want in title 的话，
    这类干净的候选会被判成不匹配，反而让 DJ 版、Remix 版排到前面。
    """
    t, w = normalize_text(title), normalize_text(want)
    if not t or not w:
        return None
    if t == w:
        exact = 0
    elif w in t:
        exact = 1
    elif t in w:
        exact = 0
    else:
        return None
    noise = sum(1 for kw in VERSION_NOISE if normalize_text(kw) in t)
    return exact, noise


async def find_kw_rid(name: str, artists: str, expected_ms: int = 0,
                      song_id_hint: str = "") -> Optional[str]:
    """在酷我里按「歌名 + 歌手」找同名同歌手的歌，拿到数字 rid。

    同名歌曲可能有 DJ 版 / Live 版 / 翻唱，光看歌名会拿错，所以再按时长筛一遍。
    """
    if not name:
        return None
    # 英文歌手名带空格（All Ends）时只取第一个词搜会把原版挤出前 20，
    # 所以全名搜不到再退到歌名单独搜，候选合并去重后统一打分
    queries = []
    if artists.strip():
        queries.append(f"{name} {artists.strip()}")
    queries.append(name)
    items = []
    seen_ids = set()
    for query in queries:
        try:
            data = await yy_call("GET", "/api/v1/search",
                                 params={"query": query, "source": "kw",
                                         "limit": 20, "page": 1},
                                 timeout=10.0)
        except HTTPException:
            continue
        for it in (data.get("data") or {}).get("items") or []:
            iid = str(it.get("id") or "")
            if iid and iid not in seen_ids:
                seen_ids.add(iid)
                items.append(it)
        # 第一组已出现歌名+歌手都命中的候选就不用再搜，省一次请求
        if any(track_matches(it, name, artists) for it in items):
            break
    exclude = _BAD_RIDS.get(song_id_hint or "", set())
    ranked: list[tuple[tuple, str]] = []
    for it in items:
        if not track_matches(it, name, artists):
            continue
        m = KW_ID_RE.match(str(it.get("id") or ""))
        rid = m.group(1) if m else ""
        if not rid:
            raw_rid = str((it.get("raw") or {}).get("rid") or "")
            rid = raw_rid if raw_rid.isdigit() else ""
        if not rid or rid in exclude:
            continue
        score = title_score(it.get("title") or (it.get("raw") or {}).get("name", ""), name)
        if score is None:
            continue
        dur = parse_duration(it.get("duration") or (it.get("raw") or {}).get("interval"))
        diff = abs(dur - expected_ms) if (expected_ms and dur) else 99999
        if expected_ms and dur and diff > max(8000, expected_ms * 0.06):
            continue              # 时长差太多，多半是另一个版本
        ranked.append(((score[0], score[1], diff), rid))
    if not ranked:
        return None
    ranked.sort()
    return ranked[0][1]


async def direct_candidate(row: dict, song_id: str) -> Optional[tuple[str, int, int]]:
    """酷我直连兜底：id 能直接用就用，跨平台的就按歌名+歌手反查酷我。"""
    rid = (KW_ID_RE.match(song_id) or [None, None])[1]
    if not rid:
        rid = await find_kw_rid(row.get("name", ""), row.get("artists", ""),
                                int(row.get("duration") or 0), song_id)
        if rid:
            rlog(f"{song_id} 跨源反查酷我 rid={rid}")
    if not rid:
        return None
    url = await direct_kw_url(rid)
    if not url:
        return None
    _LAST_RID[song_id] = rid
    return url, 128000, 0, "direct"


def quality_chain(preferred: str, types: dict) -> list[str]:
    """首选音质 + 逐档降级链，按音源声明的 _types 过滤。"""
    start = QUALITY_ORDER.index(preferred) if preferred in QUALITY_ORDER else 1
    chain = [q for q in QUALITY_ORDER[start:] if (not types) or q in types]
    return list(dict.fromkeys(chain)) or ["128k"]


async def resolve_stream_url(song_id: str, force_direct: bool = False,
                             quality: Optional[str] = None
                             ) -> tuple[str, int, int, str]:
    """quality=None 用全局设置；传合法档位则以该档为首选逐档降级。"""
    row = song_row(song_id)
    if not row:
        raise HTTPException(404, "没有这首歌")
    item = json.loads(row["track_json"]) if row.get("track_json") else None
    if not item:
        raise HTTPException(404, "缺少歌曲信息，重新搜索一次再播")

    preferred = effective_quality(quality)
    types = (item.get("raw") or {}).get("_types") or {}
    supported = quality_chain(preferred, types)

    t0 = time.time()
    # 兜底地址和正规解析同时开跑：音源卡住时不用再额外等一轮
    direct_task = asyncio.create_task(direct_candidate(row, song_id))
    try:
        if not force_direct and not yy_breaker_open():
            # 整条降级链共享一个总预算：首选档拿到全部剩余时间（三源顺序
            # 解析的慢路径不被分档重启打断）；只有首选档快速返回空/错误
            # （明确这档没有）才用剩余预算降档，不重复走已等完的链。
            budget = RESOLVE_BUDGET_BG if _background_ctx.get() else RESOLVE_BUDGET_USER
            deadline = t0 + budget
            statuses: list[str] = []
            for q in supported:
                remaining = deadline - time.time()
                if remaining < 1.0:
                    statuses.append("timeout")
                    break
                url, status = await yy_resolve_quiet(item, q, timeout=remaining)
                if url:
                    clear_yy_breaker()  # 慢但成功不熔断，还清旧熔断
                    rlog(f"{song_id} 音源解析 {q} 成功，用时 {time.time() - t0:.1f}s")
                    return url, BR_BY_QUALITY.get(q, 320000), type_size(types, q), "yy"
                statuses.append(status)
                rlog(f"{song_id} 音源解析 {q} {status}，累计 {time.time() - t0:.1f}s")
                if status == "timeout":
                    break  # 预算已耗完，不再降档重启整条链
            # 熔断只认真故障：全部超时/接口错误。任一档返回空 url 说明
            # 服务有响应（这首歌/这档没有），不熔断。后台失败不熔断
            # 由 trip_yy_breaker 内部保证。
            if statuses and all(s in ("timeout", "error") for s in statuses):
                trip_yy_breaker()
                rlog(f"{song_id} 音源解析全失败 {statuses}，熔断 25s")

        try:
            got = await direct_task
        except HTTPException:
            got = None
        if got:
            rlog(f"{song_id} 走酷我直连兜底，累计 {time.time() - t0:.1f}s")
            return got
        direct_task = None
    finally:
        if direct_task and not direct_task.done():
            direct_task.cancel()
            try:
                await direct_task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass

    raise HTTPException(502, "这首歌暂时拿不到音源（版权或接口限制），换一个版本试试")


# --------------------------------------------------------------------------
# 缓存
# --------------------------------------------------------------------------
def cache_path(row: dict) -> Optional[Path]:
    name = row.get("file_name")
    if not name:
        return None
    p = CACHE_DIR / name
    return p if p.exists() and p.stat().st_size > 0 else None


def cache_total_bytes() -> int:
    total = 0
    with db() as conn:
        for row in conn.execute("SELECT file_name FROM songs WHERE file_name IS NOT NULL"):
            p = CACHE_DIR / row["file_name"]
            if p.exists():
                total += p.stat().st_size
    return total


def enforce_cache_limit() -> None:
    try:
        limit = int(get_setting("cache_limit_mb")) * 1024 * 1024
    except ValueError:
        limit = 6 * 1024 * 1024 * 1024
    total = cache_total_bytes()
    if total <= limit:
        return
    with db() as conn:
        # 收藏的和歌单里的都不主动淘汰（缓存按歌共享，不分用户）
        favorites = {r["song_id"] for r in conn.execute(
            "SELECT song_id FROM favorites WHERE song_id<>'' "
            "UNION SELECT song_id FROM playlist_items WHERE song_id<>''"
        )}
        rows = conn.execute(
            "SELECT id, file_name FROM songs WHERE file_name IS NOT NULL "
            "ORDER BY last_played ASC, created_at ASC"
        ).fetchall()
        for row in rows:
            if total <= limit:
                break
            if row["id"] in favorites:
                continue
            p = CACHE_DIR / row["file_name"]
            if p.exists():
                total -= p.stat().st_size
                p.unlink(missing_ok=True)
            conn.execute(
                "UPDATE songs SET file_name=NULL, file_size=0, bitrate=0 WHERE id=?", (row["id"],)
            )


def lock_for(song_id: str) -> asyncio.Lock:
    if song_id not in _locks:
        _locks[song_id] = asyncio.Lock()
    return _locks[song_id]


async def transcode_to_mp3(src: Path, song_id: str,
                           bitrate: str = "320k") -> Optional[Path]:
    """把无损文件转成指定档位 MP3（128k/192k/320k，非法值按 320k）。"""
    if bitrate not in ("128k", "192k", "320k"):
        bitrate = "320k"
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    out = CACHE_DIR / f".{song_id}.transcode.mp3"
    if out.exists():
        out.unlink(missing_ok=True)

    def _run() -> bool:
        try:
            subprocess.run(
                [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                 "-i", str(src), "-map", "0:a:0", "-map_metadata", "0",
                 "-codec:a", "libmp3lame", "-b:a", bitrate, str(out)],
                check=True, timeout=180,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            return out.exists() and out.stat().st_size > 1024
        except (subprocess.SubprocessError, OSError):
            return False

    ok = await asyncio.to_thread(_run)
    if not ok:
        out.unlink(missing_ok=True)
        return None
    src.unlink(missing_ok=True)
    return out


def duration_tolerance(song_id: str, expected_ms: int) -> int:
    """容差：同平台的歌（库里时长来自该平台）卡得紧一些，跨平台的松一些。"""
    if KW_ID_RE.match(song_id or ""):
        return max(2000, int(expected_ms * 0.01))
    return max(6000, int(expected_ms * 0.03))


def probe_duration_sync(path: Path) -> float:
    """同步探测时长（秒），给启动时的缓存体检用。"""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", str(path)],
            capture_output=True, text=True, timeout=20,
        )
        return float((out.stdout or "0").strip() or 0)
    except (subprocess.SubprocessError, OSError, ValueError):
        return 0.0


async def audio_duration_ok(path: Path, expected_ms: int, song_id: str = "") -> bool:
    """用 ffprobe 核对时长：既挡残缺文件，也挡「同名不同版本」（DJ 版 / Live 版）。"""
    try:
        size = path.stat().st_size
    except OSError:
        return False
    if size < 60 * 1024:
        return False
    if expected_ms <= 0:
        return True

    def _probe() -> float:
        try:
            out = subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration",
                 "-of", "default=nw=1:nk=1", str(path)],
                capture_output=True, text=True, timeout=20,
            )
            return float((out.stdout or "0").strip() or 0)
        except (subprocess.SubprocessError, OSError, ValueError):
            return 0.0

    duration = await asyncio.to_thread(_probe)
    if duration <= 0:
        return size > 512 * 1024     # 探测不了就只按体积兜底
    tolerance = duration_tolerance(song_id, expected_ms)
    return abs(duration * 1000 - expected_ms) <= tolerance


async def audio_not_preview(path: Path, expected_ms: int) -> bool:
    """酷我直连跳过严格版本校验，但要挡试听片段：实测直连会返回 12 秒预览，
    不查就会被当成整首歌缓存下来。只做粗查（不到期望时长一半即判失败），
    不影响直连的正常歌曲。"""
    if expected_ms < 60_000:
        return True
    duration = await asyncio.to_thread(probe_duration_sync, path)
    if duration <= 0:
        try:
            return path.stat().st_size > 512 * 1024
        except OSError:
            return False
    return duration * 1000 >= expected_ms * 0.5


class FlacUnavailable(Exception):
    """无损拿不到（只能降级）；升级旧缓存时据此保留旧文件并长周期退避。"""


async def _ensure_cached_inner(song_id: str, rate_limit: int = 0, background: bool = False,
                        force: bool = False, require_flac: bool = False,
                        quality: Optional[str] = None) -> dict:
    """quality=None 用全局设置（预下载/后台保持原行为）。

    共享缓存按歌一份：已缓存直接返回实际 bitrate/format，不因本次选了
    更高音质而强制重下；未缓存时才按所选档位下载/转码并占缓存。
    """
    if background:
        _background_ctx.set(True)
    # 先只做校验不查全局设置：缓存命中时用不上，省一次 DB 读
    preferred = normalize_quality(quality)
    row = song_row(song_id)
    if row and not force:
        p = cache_path(row)
        if p:
            return cached_info(row, p)

    async with lock_for(song_id):
        row = song_row(song_id)
        old_name = row.get("file_name") if row else None
        old_path = cache_path(row) if row else None
        if row and old_path and not force:
            return cached_info(row, old_path)
        if not row:
            raise HTTPException(404, "没有这首歌")

        preferred = preferred or effective_quality()
        tmp = CACHE_DIR / f".{song_id}.part"
        client = await get_client()
        expected_ms = int(row.get("duration") or 0)
        # 总量先按时长×首选音质码率估算，拿到 content-length 后再校正
        _download_progress[song_id] = {
            "written": 0,
            "total": int(expected_ms / 1000 *
                         BR_BY_QUALITY.get(preferred, 320000) / 8)
                     if expected_ms else 0,
            "attempt": 0,
            "phase": "resolving",
            "started": time.time(),
        }

        async def download(url: str) -> int:
            written = 0
            started = time.time()
            async with client.stream("GET", url, headers={"User-Agent": UA},
                                     timeout=httpx.Timeout(90.0, connect=8.0, read=20.0)) as resp:
                if resp.status_code >= 400:
                    raise HTTPException(502, f"下载失败 HTTP {resp.status_code}")
                expected = int(resp.headers.get("content-length") or 0)
                prog = _download_progress.get(song_id)
                if prog is not None:
                    prog["phase"] = "downloading"
                    prog["written"] = 0
                    if expected:
                        prog["total"] = expected
                with tmp.open("wb") as fh:
                    async for chunk in resp.aiter_bytes(65536):
                        fh.write(chunk)
                        written += len(chunk)
                        if prog is not None:
                            prog["written"] = written
                        if rate_limit:
                            # 后台预下载限速 + 用户 prepare 时让路（分段等待）
                            while True:
                                wait = written / rate_limit - (time.time() - started)
                                if _user_prepare_active > 0:
                                    wait = max(wait, 1.0)
                                if wait <= 0:
                                    break
                                await asyncio.sleep(min(wait, 2.0))
                        else:
                            elapsed = time.time() - started
                            # 命中的 CDN 节点太慢就换个地址重来，别让用户干等
                            if elapsed > 8 and written / elapsed < 200 * 1024:
                                raise HTTPException(502, "下载太慢，换节点重试")
            if written < 1024:
                raise HTTPException(502, "下载到的文件异常（体积过小）")
            # 服务端给了长度就照着核：断流会被当成正常结束，缓存里会留下半首歌
            if expected and written < expected * 0.985:
                raise HTTPException(502, f"下载不完整（{written}/{expected}），换节点重试")
            return written

        # 解析出来的地址可能已过期、也可能落在慢节点上，最多换三次地址
        written = 0
        bitrate = 128000
        last_error: Optional[Exception] = None
        is_kw = bool(KW_ID_RE.match(song_id))
        for attempt in range(2 if require_flac else 3):
            prog = _download_progress.get(song_id)
            if prog is not None:
                prog["attempt"] = attempt + 1
                prog["phase"] = "resolving"
                prog["written"] = 0
            try:
                url, br, _, kind = await resolve_stream_url(
                    song_id, force_direct=attempt > 0 and not require_flac,
                    quality=preferred)
            except Exception:
                _download_progress.pop(song_id, None)
                raise
            if require_flac and br < 999000:
                # 只能降级说明无无损：不下载，保留旧缓存
                _download_progress.pop(song_id, None)
                raise FlacUnavailable(song_id)
            bitrate = br
            try:
                written = await download(url)
                prog = _download_progress.get(song_id)
                if prog is not None:
                    prog["phase"] = "verifying"
                # 聚合音源会拿同名不同版本充数（DJ 版 / Live 版），必须核对时长；
                # 酷我直连且 id 就是酷我的歌，音频天然对得上，不用再查
                must_verify = kind == "yy" or not is_kw
                verified = (
                    await audio_duration_ok(tmp, expected_ms, song_id)
                    if must_verify
                    else await audio_not_preview(tmp, expected_ms)
                )
                if not verified:
                    if kind == "direct":
                        bad_rid = _LAST_RID.get(song_id)
                        if bad_rid:
                            _BAD_RIDS.setdefault(song_id, set()).add(bad_rid)
                            rlog(f"{song_id} 直连命中的是别的版本，拉黑 rid={bad_rid}")
                    raise HTTPException(502, "拿到的不是原版录音，换一个来源")
                break
            except HTTPException as exc:
                last_error = exc
                tmp.unlink(missing_ok=True)
                # 下载/CDN 失败不是音源解析故障，不熔断 yy，避免连累下一首
                rlog(f"{song_id} 第 {attempt + 1} 次下载失败：{exc.detail}")
                if attempt == (1 if require_flac else 2):
                    _download_progress.pop(song_id, None)
                    raise HTTPException(502, "下载失败，换个版本或稍后再试") from exc
            except httpx.HTTPError as exc:
                last_error = exc
                tmp.unlink(missing_ok=True)
                rlog(f"{song_id} 第 {attempt + 1} 次下载异常：{exc}")
                if attempt == (1 if require_flac else 2):
                    _download_progress.pop(song_id, None)
                    raise HTTPException(502, "下载失败，稍后再试") from exc

        try:
            # 音源经常无视请求的音质，按真实文件头决定扩展名，否则浏览器会解错格式
            ext = sniff_audio_ext(tmp)
            if ext == ".flac" and preferred != "flac":
                # 源给了无损但用户选了低音质：转到所选档位
                transcoded = await transcode_to_mp3(tmp, song_id, preferred)
                if transcoded:
                    tmp = transcoded
                    written = tmp.stat().st_size
                    ext = ".mp3"
            # 码率一律按实际文件算（体积×8/时长归档，flac 记无损标记），
            # 不拿请求档位冒充：源给 128k 就记 128k，徽标如实显示降级。
            duration_ms = expected_ms
            if not duration_ms:
                probed = await asyncio.to_thread(probe_duration_sync, tmp)
                duration_ms = int(probed * 1000)
            bitrate = actual_bitrate(written, duration_ms, ext, bitrate)

            if require_flac and ext != ".flac":
                tmp.unlink(missing_ok=True)
                _download_progress.pop(song_id, None)
                raise FlacUnavailable(song_id)
            file_name = f"{song_id}{ext}"
            target = CACHE_DIR / file_name
            if target.exists() and file_name != old_name:
                target.unlink(missing_ok=True)
            os.replace(tmp, target)
        except HTTPException:
            tmp.unlink(missing_ok=True)
            raise
        except httpx.HTTPError as exc:
            tmp.unlink(missing_ok=True)
            raise HTTPException(502, f"下载失败：{exc}") from exc

        with db() as conn:
            conn.execute(
                "UPDATE songs SET file_name=?, file_size=?, bitrate=?, created_at=? WHERE id=?",
                (file_name, written, bitrate, int(time.time()), song_id),
            )
        if old_name and old_name != file_name:
            (CACHE_DIR / old_name).unlink(missing_ok=True)
        enforce_cache_limit()
        _download_progress.pop(song_id, None)
        return {"cached": False, "size": written, "bitrate": bitrate,
                "format": audio_format_from_file_name(file_name),
                "upgraded": bool(force and old_path)}


async def ensure_cached(song_id: str, quality: Optional[str] = None,
                        **kwargs) -> dict:
    """快速切歌时前端中止 prepare，服务端取消下载并清理半成品，不让中间歌继续占带宽/缓存。"""
    try:
        return await _ensure_cached_inner(song_id, quality=quality, **kwargs)
    except asyncio.CancelledError:
        _download_progress.pop(song_id, None)
        (CACHE_DIR / f"{song_id}.part").unlink(missing_ok=True)
        raise


# --------------------------------------------------------------------------
# 收藏/歌单预下载：后台低优先级，限速 1MB/s，用户 prepare 时让路
# --------------------------------------------------------------------------
PREFETCH_RATE = 1024 * 1024
PREFETCH_SCAN_INTERVAL = 600
PREFETCH_BACKOFFS = (3600, 6 * 3600, 24 * 3600)  # 连续失败递增退避，封顶 24h


FLAC_RETRY_AFTER = 7 * 24 * 3600  # 无无损的歌 7 天后再试换无损


def prefetch_candidates() -> list[tuple[str, bool]]:
    """(song_id, 是否升级无损)：未缓存优先，其次已缓存但非无损的旧歌。"""
    now = time.time()
    want_flac = (get_setting("quality") or "flac") == "flac"
    with db() as conn:
        rows = conn.execute(
            "SELECT DISTINCT s.id, s.file_name, s.bitrate, s.flac_tried_at "
            "FROM songs s WHERE s.id IN ("
            "SELECT song_id FROM favorites WHERE song_id<>'' "
            "UNION SELECT song_id FROM playlist_items WHERE song_id<>'')"
        ).fetchall()
    fresh, upgrade = [], []
    for r in rows:
        if _prefetch_backoff.get(r["id"], 0) > now:
            continue
        name = r["file_name"]
        cached = bool(name and (CACHE_DIR / name).exists()
                      and (CACHE_DIR / name).stat().st_size > 0)
        if not cached:
            fresh.append((r["id"], False))
        elif (want_flac and not name.endswith(".flac")
              and now - (r["flac_tried_at"] or 0) > FLAC_RETRY_AFTER):
            upgrade.append((r["id"], True))
    return fresh + upgrade


async def prefetch_worker() -> None:
    await asyncio.sleep(30)
    while True:
        try:
            queue = prefetch_candidates()
            _prefetch_state.update(queue=len(queue), last_scan=int(time.time()))
            if queue:
                rlog(f"预下载队列 {len(queue)} 首")
            for song_id, is_upgrade in queue:
                while _user_prepare_active > 0:
                    await asyncio.sleep(2)
                _prefetch_state["current"] = song_id
                try:
                    info = await ensure_cached(song_id, rate_limit=PREFETCH_RATE,
                                               background=True, force=is_upgrade,
                                               require_flac=is_upgrade)
                    _prefetch_fail_count.pop(song_id, None)
                    _prefetch_state["done"] += 1
                    _prefetch_state["queue"] = max(0, _prefetch_state["queue"] - 1)
                    rlog(f"预下载完成 {song_id} size={info.get('size')} "
                         f"bitrate={info.get('bitrate')} 剩余约 {_prefetch_state['queue']}")
                except FlacUnavailable:
                    with db() as conn:
                        conn.execute(
                            "UPDATE songs SET flac_tried_at=? WHERE id=?",
                            (int(time.time()), song_id))
                    _prefetch_state["done"] += 1
                    _prefetch_state["queue"] = max(0, _prefetch_state["queue"] - 1)
                    rlog(f"预下载 {song_id} 无无损，保留旧缓存，7 天后再试")
                except Exception as exc:
                    _prefetch_state["failed"] += 1
                    n = _prefetch_fail_count.get(song_id, 0) + 1
                    _prefetch_fail_count[song_id] = n
                    backoff = PREFETCH_BACKOFFS[min(n - 1, len(PREFETCH_BACKOFFS) - 1)]
                    _prefetch_backoff[song_id] = time.time() + backoff
                    rlog(f"预下载失败 {song_id}: {exc}，连续失败 {n} 次，"
                         f"{backoff // 3600} 小时后重试")
                _prefetch_state["current"] = ""
                await asyncio.sleep(1)
        except Exception as exc:
            rlog(f"预下载扫描异常: {exc}")
        await asyncio.sleep(PREFETCH_SCAN_INTERVAL)


# --------------------------------------------------------------------------
# 封面缓存
# --------------------------------------------------------------------------
def cover_cache_path(url: str) -> Path:
    return COVER_DIR / hashlib.md5(url.encode()).hexdigest()


_COVER_PLACEHOLDER = (
    b'<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300">'
    b'<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
    b'<stop offset="0" stop-color="#3a4152"/><stop offset="1" stop-color="#232833"/>'
    b'</linearGradient></defs>'
    b'<rect width="300" height="300" fill="url(#g)"/>'
    b'<text x="150" y="175" font-size="90" text-anchor="middle" fill="#8b93a7">&#9834;</text>'
    b'</svg>'
)


async def fetch_cover(url: str) -> tuple[bytes, str]:
    """封面拉不到时返回统一占位图，不让前端出现破图；占位图不写入缓存。"""
    if not url:
        return _COVER_PLACEHOLDER, "image/svg+xml"
    p = cover_cache_path(url)
    if p.exists() and p.stat().st_size > 0:
        return p.read_bytes(), "image/jpeg"
    client = await get_client()
    try:
        r = await client.get(url, headers={"User-Agent": UA})
    except httpx.HTTPError:
        return _COVER_PLACEHOLDER, "image/svg+xml"
    if r.status_code != 200 or not r.content:
        return _COVER_PLACEHOLDER, "image/svg+xml"
    p.write_bytes(r.content)
    ctype = r.headers.get("content-type", "image/jpeg").split(";")[0]
    return r.content, ctype


# --------------------------------------------------------------------------
# FastAPI
# --------------------------------------------------------------------------
app = FastAPI(title="听歌", docs_url=None, redoc_url=None)


def repair_cached_extensions() -> None:
    """修正历史缓存：错误扩展名改名，残缺文件直接丢掉重下。"""
    try:
        with db() as conn:
            rows = conn.execute(
                "SELECT id, file_name, file_size, duration FROM songs "
                "WHERE file_name IS NOT NULL"
            ).fetchall()
            for row in rows:
                p = CACHE_DIR / row["file_name"]
                if not p.exists():
                    continue
                real_size = p.stat().st_size
                db_size = int(row["file_size"] or 0)
                expected = int(row["duration"] or 0)
                bad = False
                # 数据库记录和实际体积差太多 = 上次没下载完整
                if db_size and abs(real_size - db_size) > max(65536, db_size * 0.02):
                    bad = True
                # 时长对不上 = 缓存的是另一个版本（DJ 版 / Live 版）或者被截断了
                if not bad and expected:
                    real_dur = probe_duration_sync(p)
                    if real_dur > 0 and abs(real_dur * 1000 - expected) > duration_tolerance(
                        row["id"], expected
                    ):
                        bad = True
                        rlog(f"清掉版本不符的缓存 {row['id']} {p.name} "
                             f"实际 {real_dur:.1f}s / 期望 {expected / 1000:.1f}s")
                if bad:
                    p.unlink(missing_ok=True)
                    conn.execute(
                        "UPDATE songs SET file_name=NULL, file_size=0 WHERE id=?", (row["id"],)
                    )
                    continue
                real = sniff_audio_ext(p)
                if p.suffix.lower() != real:
                    target = p.with_suffix(real)
                    if target.exists():
                        target.unlink(missing_ok=True)
                    p.rename(target)
                    conn.execute(
                        "UPDATE songs SET file_name=? WHERE id=?", (target.name, row["id"])
                    )
    except Exception:
        pass


@app.on_event("startup")
async def _startup() -> None:
    init_db()
    await asyncio.to_thread(repair_cached_extensions)
    asyncio.create_task(prefetch_worker())


@app.get("/api/auth/me")
async def api_auth_me(request: Request):
    with db() as conn:
        claimed = conn.execute(
            "SELECT 1 FROM users WHERE id='default' AND password_hash<>''"
        ).fetchone()
    return {"user": public_user(current_user(request)),
            "admin_claimed": bool(claimed)}


@app.post("/api/auth/register")
async def api_auth_register(payload: dict, request: Request):
    username = str(payload.get("username") or "").strip()
    password = str(payload.get("password") or "")
    invite = str(payload.get("invite_code") or "").strip()
    if not re.fullmatch(r"[\w\u4e00-\u9fff-]{2,20}", username):
        raise HTTPException(400, "用户名 2-20 个字，只能用中文、字母、数字、下划线")
    if username.lower() in ("default", "guest", "system"):
        raise HTTPException(400, "这个用户名不能用")
    if len(password) < 6:
        raise HTTPException(400, "密码至少 6 位")
    auth_rate_limit(f"register:{request.client.host if request.client else ''}")
    with db() as conn:
        dup = conn.execute(
            "SELECT 1 FROM users WHERE username_key=?", (username.lower(),)
        ).fetchone()
        if dup:
            raise HTTPException(400, "用户名已被注册")
        admin = conn.execute(
            "SELECT password_hash FROM users WHERE id='default'"
        ).fetchone()
        admin_claimed = bool(admin and admin["password_hash"])
        if not admin_claimed:
            # 管理员认领：用认领码注册，账号 id 就是 default，老数据直接归他
            claim = get_setting("admin_claim_code")
            if not claim or not secrets.compare_digest(invite, claim):
                raise HTTPException(400, "认领码不对，管理员尚未认领")
            conn.execute(
                "UPDATE users SET username=?, username_key=?, password_hash=?, "
                "role='admin', name=? WHERE id='default'",
                (username, username.lower(), hash_password(password), username),
            )
            conn.execute(
                "UPDATE settings SET value='' WHERE key='admin_claim_code'")
            user_id, role = "default", "admin"
        else:
            code = get_setting("invite_code")
            if not code or not secrets.compare_digest(invite, code):
                raise HTTPException(400, "邀请码不对")
            user_id = "u_" + secrets.token_hex(6)
            role = "user"
            conn.execute(
                "INSERT INTO users(id, name, username, username_key, "
                "password_hash, role, created_at) VALUES(?,?,?,?,?,?,?)",
                (user_id, username, username, username.lower(),
                 hash_password(password), role, int(time.time())),
            )
    token = make_session(user_id)
    return session_response(
        {"user": {"id": user_id, "username": username, "role": role}}, token)


@app.post("/api/auth/login")
async def api_auth_login(payload: dict, request: Request):
    username = str(payload.get("username") or "").strip()
    password = str(payload.get("password") or "")
    auth_rate_limit(f"login:{request.client.host if request.client else ''}:{username.lower()}")
    with db() as conn:
        row = conn.execute(
            "SELECT id, username, password_hash, role, disabled FROM users "
            "WHERE username_key=?", (username.lower(),),
        ).fetchone()
    if not row or not verify_password(password, row["password_hash"]):
        raise HTTPException(401, "用户名或密码不对")
    if row["disabled"]:
        raise HTTPException(403, "账号已被禁用")
    token = make_session(row["id"])
    return session_response({"user": public_user(dict(row))}, token)


@app.post("/api/auth/logout")
async def api_auth_logout(request: Request):
    token = request.cookies.get(SESSION_COOKIE, "")
    if token:
        with db() as conn:
            conn.execute(
                "DELETE FROM sessions WHERE token_hash=?",
                (hashlib.sha256(token.encode()).hexdigest(),),
            )
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp


@app.post("/api/auth/change-password")
async def api_auth_change_password(payload: dict, request: Request):
    user = require_user(request)
    old = str(payload.get("old_password") or "")
    new = str(payload.get("new_password") or "")
    if len(new) < 6:
        raise HTTPException(400, "新密码至少 6 位")
    with db() as conn:
        row = conn.execute(
            "SELECT password_hash FROM users WHERE id=?", (user["id"],)
        ).fetchone()
        if not row or not verify_password(old, row["password_hash"]):
            raise HTTPException(401, "原密码不对")
        conn.execute(
            "UPDATE users SET password_hash=? WHERE id=?",
            (hash_password(new), user["id"]),
        )
        # 改密码后其它设备全部下线，只保留当前会话
        token = request.cookies.get(SESSION_COOKIE, "")
        conn.execute(
            "DELETE FROM sessions WHERE user_id=? AND token_hash<>?",
            (user["id"], hashlib.sha256(token.encode()).hexdigest()),
        )
    return {"ok": True}


@app.get("/api/admin/users")
async def api_admin_users(request: Request):
    require_admin(request)
    with db() as conn:
        rows = conn.execute(
            "SELECT u.id, u.username, u.role, u.disabled, u.created_at, "
            "(SELECT COUNT(*) FROM favorites f WHERE f.owner=u.id) fav_count, "
            "(SELECT COUNT(*) FROM playlists p WHERE p.owner=u.id) playlist_count "
            "FROM users u WHERE u.username<>'' ORDER BY u.created_at"
        ).fetchall()
    return {"users": [dict(r) for r in rows],
            "invite_code": get_setting("invite_code")}


@app.post("/api/admin/users/{user_id}/reset-password")
async def api_admin_reset_password(user_id: str, payload: dict, request: Request):
    require_admin(request)
    new = str(payload.get("new_password") or "")
    if len(new) < 6:
        raise HTTPException(400, "新密码至少 6 位")
    with db() as conn:
        cur = conn.execute(
            "UPDATE users SET password_hash=? WHERE id=? AND username<>''",
            (hash_password(new), user_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "没有这个用户")
        conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
    return {"ok": True}


@app.post("/api/admin/users/{user_id}/disabled")
async def api_admin_set_disabled(user_id: str, payload: dict, request: Request):
    admin = require_admin(request)
    if user_id == admin["id"]:
        raise HTTPException(400, "不能禁用自己")
    disabled = 1 if payload.get("disabled") else 0
    with db() as conn:
        cur = conn.execute(
            "UPDATE users SET disabled=? WHERE id=? AND username<>''",
            (disabled, user_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "没有这个用户")
        if disabled:
            conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
    return {"ok": True}


@app.delete("/api/admin/users/{user_id}")
async def api_admin_delete_user(user_id: str, request: Request):
    admin = require_admin(request)
    if user_id == admin["id"] or user_id == "default":
        raise HTTPException(400, "不能删除管理员账号")
    with db() as conn:
        row = conn.execute(
            "SELECT 1 FROM users WHERE id=? AND username<>''", (user_id,)
        ).fetchone()
        if not row:
            raise HTTPException(404, "没有这个用户")
        conn.execute(
            "DELETE FROM playlist_items WHERE playlist_id IN "
            "(SELECT id FROM playlists WHERE owner=?)", (user_id,))
        conn.execute("DELETE FROM playlists WHERE owner=?", (user_id,))
        conn.execute("DELETE FROM favorites WHERE owner=?", (user_id,))
        conn.execute("DELETE FROM play_history WHERE user_id=?", (user_id,))
        conn.execute("DELETE FROM sessions WHERE user_id=?", (user_id,))
        conn.execute("DELETE FROM users WHERE id=?", (user_id,))
    return {"ok": True}


@app.post("/api/admin/invite-code")
async def api_admin_invite_code(payload: dict, request: Request):
    require_admin(request)
    code = str(payload.get("invite_code") or "").strip()
    if payload.get("regenerate"):
        code = secrets.token_urlsafe(9)
    if len(code) < 4:
        raise HTTPException(400, "邀请码至少 4 位（留空等于关闭注册请用禁用）")
    set_setting("invite_code", code)
    return {"invite_code": code}


@app.get("/api/search")
async def api_search(
    request: Request,
    q: str = Query("", max_length=80),
    limit: int = Query(30, ge=1, le=50),
    page: int = Query(1, ge=1),
    source: str = Query("", max_length=8),
):
    q = q.strip()
    if not q:
        return {"songs": [], "total": 0, "page": page, "source": ""}
    data = await search_songs(q, limit, page, source)
    for s in data["songs"]:
        try:                       # 单条脏数据不要毁掉整次搜索
            upsert_song(s)
        except Exception as exc:
            rlog(f"搜索入库失败 {s.get('id')}: {exc}")
    with db() as conn:
        owner = current_owner(request)
        favs = ({r["song_id"] for r in conn.execute(
            "SELECT song_id FROM favorites WHERE owner=?", (owner,))}
            if owner else set())
        cached = {r["id"] for r in conn.execute("SELECT id FROM songs WHERE file_name IS NOT NULL")}
    for s in data["songs"]:
        s.pop("track_json", None)
        s["favorite"] = s["id"] in favs
        s["cached"] = s["id"] in cached
    return data


@app.get("/api/song/{song_id}/prepare")
async def api_prepare(song_id: str, request: Request,
                      quality: Optional[str] = Query(default=None),
                      ptoken: str = Query(default="", max_length=64)):
    global _user_prepare_active
    _user_prepare_active += 1
    key = (song_id, ptoken)
    task = None
    try:
        # 非法 quality 校验为 None，回落管理员全局设置，不报错
        # 客户端快速切歌时显式取消（prepare-cancel 按令牌），中间歌不再继续下载进缓存
        task = asyncio.create_task(
            ensure_cached(song_id, quality=normalize_quality(quality)))
        if ptoken:
            _prepare_tasks[key] = task
        try:
            while not task.done():
                done, _ = await asyncio.wait({task}, timeout=0.5)
                if done:
                    break
                if await request.is_disconnected():
                    task.cancel()
                    break
            info = await task
        except asyncio.CancelledError:
            raise HTTPException(499, "客户端已取消")
    finally:
        if ptoken and _prepare_tasks.get(key) is task:
            _prepare_tasks.pop(key, None)
        _user_prepare_active -= 1
    owner = current_owner(request)
    if owner:
        with db() as conn:
            conn.execute(
                "INSERT INTO play_history(user_id, song_id, played_at) VALUES(?,?,?) "
                "ON CONFLICT(user_id, song_id) DO UPDATE SET played_at=excluded.played_at",
                (owner, song_id, int(time.time())),
            )
    row = song_row(song_id) or {}
    return {
        "id": song_id,
        "name": row.get("name", ""),
        "artists": row.get("artists", ""),
        "album": row.get("album", ""),
        "cover": row.get("cover", ""),
        "duration": row.get("duration", 0),
        **info,
    }


@app.post("/api/song/{song_id}/prepare-cancel")
async def api_prepare_cancel(song_id: str,
                             ptoken: str = Query(default="", max_length=64)):
    """前端快速切歌时取消自己上一次 prepare，服务端停下载并清理半成品。"""
    task = _prepare_tasks.get((song_id, ptoken)) if ptoken else None
    if task and not task.done():
        task.cancel()
        return {"cancelled": True}
    return {"cancelled": False}


@app.get("/api/song/{song_id}/download-progress")
async def api_download_progress(song_id: str):
    prog = _download_progress.get(song_id)
    if not prog:
        return {"downloading": False}
    total = int(prog.get("total") or 0)
    written = int(prog.get("written") or 0)
    percent = min(99, int(written / total * 100)) if total else None
    return {
        "downloading": True,
        "written": written,
        "total": total,
        "percent": percent,
        "attempt": prog.get("attempt", 0),
        "phase": prog.get("phase", ""),
        "elapsed": round(time.time() - prog.get("started", time.time()), 1),
    }


@app.get("/api/song/{song_id}/lyric")
async def api_lyric(song_id: str):
    row = song_row(song_id)
    if not row or not row.get("track_json"):
        return {"lrc": "", "tlyric": ""}
    try:
        data = await yy_call("POST", "/api/v1/lyrics",
                             payload={"track": json.loads(row["track_json"])})
    except HTTPException:
        return {"lrc": "", "tlyric": ""}
    return {"lrc": (data.get("data") or {}).get("lyric", "") or "", "tlyric": ""}


MEDIA_TYPES = {
    ".flac": "audio/flac",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
}


def guess_media_type(path: Path) -> str:
    return MEDIA_TYPES.get(path.suffix.lower(), "application/octet-stream")


def sniff_audio_ext(path: Path) -> str:
    """按文件头判断真实音频格式——音源返回的码率经常和请求的不一致。"""
    try:
        with path.open("rb") as fh:
            head = fh.read(12)
    except OSError:
        return ".mp3"
    if head[:4] == b"fLaC":
        return ".flac"
    if head[:4] == b"OggS":
        return ".ogg"
    if head[:4] == b"ID3":
        return ".mp3"
    if len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0:
        return ".mp3"
    if head[4:8] == b"ftyp":
        return ".m4a"
    return ".mp3"


def parse_range(header: str, size: int) -> tuple[Optional[int], int]:
    try:
        unit, _, spec = header.partition("=")
        if unit.strip().lower() != "bytes":
            return None, 0
        first, _, last = spec.strip().partition("-")
        if first:
            start = int(first)
            end = int(last) if last else size - 1
        else:
            suffix = int(last)
            start = max(size - suffix, 0)
            end = size - 1
        if start >= size:
            return None, 0
        return start, min(end, size - 1)
    except (ValueError, TypeError):
        return None, 0


def iter_file(path: Path, start: int, end: int, chunk: int = 65536) -> AsyncIterator[bytes]:
    async def gen():
        with path.open("rb") as fh:
            fh.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                data = fh.read(min(chunk, remaining))
                if not data:
                    break
                remaining -= len(data)
                yield data

    return gen()


def stream_file(path: Path, request: Request) -> Response:
    size = path.stat().st_size
    ctype = guess_media_type(path)
    range_header = request.headers.get("range")
    if not range_header:
        return StreamingResponse(
            iter_file(path, 0, size - 1),
            media_type=ctype,
            headers={
                "Content-Length": str(size),
                "Accept-Ranges": "bytes",
                "Cache-Control": "public, max-age=86400",
            },
        )
    start, end = parse_range(range_header, size)
    if start is None:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
    return StreamingResponse(
        iter_file(path, start, end),
        status_code=206,
        media_type=ctype,
        headers={
            "Content-Length": str(end - start + 1),
            "Content-Range": f"bytes {start}-{end}/{size}",
            "Accept-Ranges": "bytes",
            "Cache-Control": "public, max-age=86400",
        },
    )


@app.get("/media/{song_id}")
async def api_media(song_id: str, request: Request):
    row = song_row(song_id)
    if not row:
        raise HTTPException(404, "没有这首歌")
    p = cache_path(row)
    if not p:
        return JSONResponse({"error": "not_cached"}, status_code=409)
    mark_played(song_id)
    return stream_file(p, request)


@app.get("/api/cover")
async def api_cover(u: str = Query("", max_length=500)):
    body, ctype = await fetch_cover(u)
    return Response(content=body, media_type=ctype,
                    headers={"Cache-Control": "public, max-age=604800"})


# --------------------------------------------------------------------------
# 歌单导入：外部歌单（网易云 / QQ / 酷狗 / B站收藏夹）→ 本地歌单
#
# 解析在 playlist_import.py 里做；这里负责「逐首在音源里找对应歌曲」。
# 音源是单线程的，所以导入任务用信号量排队跑，不跟正常播放抢带宽。
# --------------------------------------------------------------------------
_IMPORT_PROGRESS: dict[str, dict] = {}
_IMPORT_TASKS: dict[str, asyncio.Task] = {}   # 必须留引用，否则后台任务可能被回收
_IMPORT_SEM: Optional[asyncio.Semaphore] = None


def start_import_task(pid: str) -> None:
    task = asyncio.create_task(import_worker(pid))
    _IMPORT_TASKS[pid] = task
    task.add_done_callback(lambda _t: _IMPORT_TASKS.pop(pid, None))


def import_sem() -> asyncio.Semaphore:
    """延迟创建信号量，避免模块导入时还没有事件循环。"""
    global _IMPORT_SEM
    if _IMPORT_SEM is None:
        _IMPORT_SEM = asyncio.Semaphore(1)
    return _IMPORT_SEM


def playlist_row(pid: str, owner: Optional[str]) -> Optional[dict]:
    if not owner:
        return None
    with db() as conn:
        row = conn.execute(
            "SELECT * FROM playlists WHERE id=? AND owner=?", (pid, owner)
        ).fetchone()
    return dict(row) if row else None


def pick_best_match(items: list[dict], title: str, artists: str, duration: int,
                    check_artist: bool = True) -> Optional[dict]:
    """从搜索结果里挑最像原版的一条。

    关键在 artist_hit 这一层：歌单给的歌手是可靠的，就直接比；不可靠（B 站标题
    里歌手歌名顺序随机）时，改看「候选歌手有没有出现在标题里」——原唱的歌手名
    通常就在标题里，翻唱/DJ 版的不会。
    """
    want = normalize_text(title)
    if not want:
        return None
    toks = [normalize_text(t) for t in artist_tokens(artists) if t]

    ranked: list[tuple[tuple, dict]] = []
    for it in items:
        cand_title = it.get("title") or (it.get("raw") or {}).get("name") or ""
        cand = normalize_text(cand_title)
        if not cand:
            continue
        # 双向包含：既能处理「歌名 - 歌手」，也能处理标题被截短的情况
        if want not in cand and cand not in want:
            continue
        score = title_score(cand_title, title)
        exact, noise = score if score else (1, 2)

        cand_artist = normalize_text(it.get("artist") or "")
        if cand_artist and cand_artist in want:
            artist_hit = 0                      # 候选歌手就在标题里，基本就是原唱
        elif check_artist and toks:
            artist_hit = 0 if any(t and t in cand_artist for t in toks) else 2
        else:
            artist_hit = 1                      # 判断不了，排在中间

        # 「纯音乐」「群星」这类歌手名，多半是打包上传的，不是原唱
        if cand_artist in ("纯音乐", "群星", "未知", "网络歌手"):
            artist_hit += 1

        cand_dur = parse_duration(it.get("duration") or (it.get("raw") or {}).get("interval"))
        if duration and cand_dur:
            diff = abs(cand_dur - duration)
            if diff > max(8000, duration * 0.06):
                continue        # 时长差太多，多半是另一个版本
        else:
            diff = 99999

        ranked.append(((artist_hit, exact, noise, diff), it))

    if not ranked:
        return None
    ranked.sort(key=lambda x: x[0])
    return ranked[0][1]


async def match_playlist_track(title: str, artists: str, duration: int,
                               platform: str = "") -> Optional[dict]:
    """在音源里按「歌名 + 主歌手」找歌，返回 map_item 后的曲目。"""
    if not title:
        return None
    check_artist = True
    main = (artist_tokens(artists) or [""])[0]
    if platform == "bili":
        # B 站标题本身就是「歌手 - 歌名」，再拼一次歌手反而会重复；歌手靠软判断
        check_artist = False
        main = ""
    # 先带歌手搜（更准），搜不到再只搜歌名
    queries = [f"{title} {main}".strip()] if main else []
    queries.append(title)

    for q in queries:
        for src in ("kw", "mg", "kg"):
            try:
                data = await yy_call(
                    "GET", "/api/v1/search",
                    params={"query": q, "source": src, "limit": 15, "page": 1},
                    timeout=8.0,
                )
            except HTTPException:
                continue
            block = data.get("data") or {}
            items = block.get("items") or []
            best = pick_best_match(items, title, artists, duration, check_artist)
            if best:
                mapped = map_item(best)
                if mapped["id"]:
                    return mapped
    return None


async def import_worker(pid: str) -> None:
    """后台任务：把歌单里还没匹配的曲目逐首匹配到音源。"""
    async with import_sem():
        with db() as conn:
            rows = conn.execute(
                "SELECT pos, song_id, title, artists, duration, extra "
                "FROM playlist_items WHERE playlist_id=? ORDER BY pos", (pid,)
            ).fetchall()
        total = len(rows)
        _IMPORT_PROGRESS[pid] = {"processed": 0, "total": total, "matched": 0}
        matched = 0
        try:
            for row in rows:
                pos = row["pos"]
                if row["song_id"]:
                    matched += 1
                    _IMPORT_PROGRESS[pid]["processed"] += 1
                    _IMPORT_PROGRESS[pid]["matched"] = matched
                    continue

                with db() as conn:
                    pl_row = conn.execute(
                        "SELECT * FROM playlists WHERE id=?", (pid,)).fetchone()
                pl = dict(pl_row) if pl_row else None
                song = await match_playlist_track(
                    row["title"], row["artists"], int(row["duration"] or 0),
                    (pl or {}).get("platform", ""),
                )
                if song:
                    upsert_song(song)
                    with db() as conn:
                        conn.execute(
                            "UPDATE playlist_items SET song_id=? WHERE playlist_id=? AND pos=?",
                            (song["id"], pid, pos),
                        )
                    matched += 1

                _IMPORT_PROGRESS[pid]["processed"] += 1
                _IMPORT_PROGRESS[pid]["matched"] = matched
                with db() as conn:
                    conn.execute(
                        "UPDATE playlists SET matched=?, updated_at=? WHERE id=?",
                        (matched, int(time.time()), pid),
                    )
                await asyncio.sleep(0.05)   # 别把音源压满

            status = "ready" if matched else "empty"
            with db() as conn:
                conn.execute(
                    "UPDATE playlists SET matched=?, status=?, updated_at=? WHERE id=?",
                    (matched, status, int(time.time()), pid),
                )
            rlog(f"歌单 {pid} 导入完成：{matched}/{total} 首匹配成功")
        except asyncio.CancelledError:
            with db() as conn:
                conn.execute(
                    "UPDATE playlists SET status='partial', updated_at=? WHERE id=?",
                    (int(time.time()), pid),
                )
            raise
        except Exception as exc:      # 单次导入出错不该拖垮服务
            rlog(f"歌单 {pid} 导入异常：{exc}")
            with db() as conn:
                conn.execute(
                    "UPDATE playlists SET status='partial', error=?, updated_at=? WHERE id=?",
                    (str(exc)[:200], int(time.time()), pid),
                )
        finally:
            _IMPORT_PROGRESS.pop(pid, None)


def playlist_progress(row: dict) -> dict:
    """把内存进度和库里的记录合并成给前端的进度对象。"""
    p = _IMPORT_PROGRESS.get(row["id"])
    if p:
        total, processed, matched = p["total"], p["processed"], p["matched"]
    else:
        total = int(row.get("track_count") or 0)
        matched = int(row.get("matched") or 0)
        processed = matched if row.get("status") != "matching" else 0
    return {
        "total": total,
        "processed": processed,
        "matched": matched,
        "done": row.get("status") in ("ready", "empty", "partial", "failed"),
    }


@app.post("/api/playlists/import")
async def api_playlist_import(payload: dict, request: Request):
    """解析外部歌单链接并开始导入。解析同步完成，匹配在后台跑。"""
    owner = require_user(request)["id"]
    text = str(payload.get("url") or "").strip()
    if not text:
        raise HTTPException(400, "请粘贴歌单链接")

    try:
        parsed = await plimport.parse(text)
    except plimport.ParseError as exc:
        raise HTTPException(400, str(exc)) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"抓取歌单失败：{exc.__class__.__name__}") from exc

    with db() as conn:
        exist = conn.execute(
            "SELECT id FROM playlists WHERE owner=? AND platform=? AND source_id=?",
            (owner, parsed.platform, parsed.source_id),
        ).fetchone()
    if exist:
        row = playlist_row(exist["id"], owner)
        return {
            "playlist": row,
            "progress": playlist_progress(row),
            "duplicated": True,
            "message": "这个歌单已经导入过了",
        }

    pid = "pl_" + hashlib.md5(
        f"{owner}:{parsed.platform}:{parsed.source_id}:{time.time()}".encode()
    ).hexdigest()[:12]
    now = int(time.time())
    with db() as conn:
        conn.execute(
            "INSERT INTO playlists(id, owner, title, subtitle, platform, source_url,"
            " source_id, cover, track_count, matched, status, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,0,'matching',?,?)",
            (pid, owner, parsed.title, parsed.subtitle, parsed.platform,
             parsed.source_url, parsed.source_id, parsed.cover, len(parsed.tracks), now, now),
        )
        conn.executemany(
            "INSERT INTO playlist_items(playlist_id, pos, song_id, title, artists,"
            " album, duration, extra) VALUES(?,?,'',?,?,?,?,?)",
            [(pid, i, t.title, t.artists, t.album, t.duration, t.extra)
             for i, t in enumerate(parsed.tracks)],
        )

    start_import_task(pid)
    row = playlist_row(pid, owner)
    return {"playlist": row, "progress": playlist_progress(row), "duplicated": False}


@app.post("/api/playlists")
async def api_playlist_create(payload: dict, request: Request):
    """主动创建空歌单，之后从搜索/收藏/最近往里加歌。"""
    owner = require_user(request)["id"]
    title = str(payload.get("title") or "").strip()[:60]
    if not title:
        raise HTTPException(400, "歌单名不能为空")
    pid = "pl_" + secrets.token_hex(6)
    now = int(time.time())
    with db() as conn:
        conn.execute(
            "INSERT INTO playlists(id, owner, title, subtitle, platform, "
            "source_url, source_id, cover, track_count, matched, status, "
            "created_at, updated_at) VALUES(?,?,?,'我创建的歌单','manual','',?,"
            "'',0,0,'ready',?,?)",
            (pid, owner, title, pid, now, now),
        )
    return {"playlist": playlist_row(pid, owner)}


@app.post("/api/playlists/{pid}/items")
async def api_playlist_item_add(pid: str, payload: dict, request: Request):
    """把一首歌加到歌单末尾；已在歌单里则提示不重复加。"""
    owner = require_user(request)["id"]
    row = playlist_row(pid, owner)
    if not row:
        raise HTTPException(404, "没有这个歌单")
    song_id = str(payload.get("song_id") or "").strip()
    if not song_id:
        raise HTTPException(400, "请选择一首歌")
    with db() as conn:
        song = conn.execute(
            "SELECT id, name, artists, album, duration FROM songs WHERE id=?",
            (song_id,),
        ).fetchone()
        if not song:
            raise HTTPException(400, "这首歌还没入库，先搜索一次再加")
        dup = conn.execute(
            "SELECT pos FROM playlist_items WHERE playlist_id=? AND song_id=?",
            (pid, song_id),
        ).fetchone()
        if dup:
            return {"ok": True, "duplicated": True, "pos": dup["pos"],
                    "message": f"《{song['name']}》已经在「{row['title']}」里了"}
        pos = conn.execute(
            "SELECT COALESCE(MAX(pos), -1) + 1 AS p FROM playlist_items "
            "WHERE playlist_id=?", (pid,),
        ).fetchone()["p"]
        conn.execute(
            "INSERT INTO playlist_items(playlist_id, pos, song_id, title, "
            "artists, album, duration, extra) VALUES(?,?,?,?,?,?,?,'')",
            (pid, pos, song_id, song["name"], song["artists"],
             song["album"], song["duration"]),
        )
        total = conn.execute(
            "SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?", (pid,),
        ).fetchone()["c"]
        matched = conn.execute(
            "SELECT COUNT(*) c FROM playlist_items "
            "WHERE playlist_id=? AND song_id<>''", (pid,),
        ).fetchone()["c"]
        status = "ready" if matched >= total else "partial"
        conn.execute(
            "UPDATE playlists SET track_count=?, matched=?, status=?, updated_at=? "
            "WHERE id=?", (total, matched, status, int(time.time()), pid))
    return {"ok": True, "duplicated": False, "pos": pos,
            "message": f"已加到「{row['title']}」"}


@app.get("/api/playlists")
async def api_playlists(request: Request):
    owner = require_user(request)["id"]
    with db() as conn:
        rows = conn.execute(
            "SELECT * FROM playlists WHERE owner=? ORDER BY created_at DESC", (owner,)
        ).fetchall()
    return {
        "playlists": [
            {**dict(r), "progress": playlist_progress(dict(r))} for r in rows
        ]
    }


@app.get("/api/playlists/{pid}")
async def api_playlist_detail(pid: str, request: Request):
    owner = require_user(request)["id"]
    row = playlist_row(pid, owner)
    if not row:
        raise HTTPException(404, "没有这个歌单")
    with db() as conn:
        items = conn.execute(
            """
            SELECT i.pos, i.song_id, i.title AS raw_title, i.artists AS raw_artists,
                   i.album AS raw_album, i.duration AS raw_duration, i.extra,
                   s.id, s.name, s.artists, s.album, s.cover, s.duration, s.file_name
            FROM playlist_items i LEFT JOIN songs s ON s.id = i.song_id
            WHERE i.playlist_id=? ORDER BY i.pos
            """,
            (pid,),
        ).fetchall()
    songs = []
    for it in items:
        d = dict(it)
        missing = not d.get("song_id")
        songs.append({
            "pos": d["pos"],
            "id": d.get("song_id") or f"missing_{pid}_{d['pos']}",
            "name": d.get("name") or d.get("raw_title") or "",
            "artists": d.get("artists") or d.get("raw_artists") or "",
            "album": d.get("album") or d.get("raw_album") or "",
            "cover": d.get("cover") or "",
            "duration": d.get("duration") or d.get("raw_duration") or 0,
            "file_name": d.get("file_name"),
            "missing": missing,
            "raw_title": d.get("raw_title") or "",
        })
    return {
        "playlist": {**row, "progress": playlist_progress(row)},
        "songs": songs,
        "missing": sum(1 for s in songs if s["missing"]),
    }


@app.post("/api/playlists/{pid}/items/{pos}/match")
async def api_playlist_item_match(pid: str, pos: int, payload: dict, request: Request):
    """手动补歌/换源：把搜索选中的歌填到歌单原来的位置。"""
    owner = require_user(request)["id"]
    if not playlist_row(pid, owner):
        raise HTTPException(404, "没有这个歌单")
    song_id = str(payload.get("song_id") or "").strip()
    if not song_id:
        raise HTTPException(400, "请选择一首歌")
    with db() as conn:
        song = conn.execute(
            "SELECT id, name, artists FROM songs WHERE id=?", (song_id,)
        ).fetchone()
        if not song:
            raise HTTPException(400, "这首歌还没入库，先搜索一次再选")
        cur = conn.execute(
            "UPDATE playlist_items SET song_id=? WHERE playlist_id=? AND pos=?",
            (song_id, pid, pos),
        )
        if cur.rowcount == 0:
            raise HTTPException(404, "歌单里没有这个位置")
        matched = conn.execute(
            "SELECT COUNT(*) c FROM playlist_items "
            "WHERE playlist_id=? AND song_id<>''", (pid,),
        ).fetchone()["c"]
        total = conn.execute(
            "SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?", (pid,),
        ).fetchone()["c"]
        status = "ready" if matched >= total else "partial"
        conn.execute(
            "UPDATE playlists SET matched=?, status=?, updated_at=? WHERE id=?",
            (matched, status, int(time.time()), pid),
        )
    return {"ok": True, "matched": matched, "total": total,
            "song": {"id": song["id"], "name": song["name"],
                     "artists": song["artists"]}}


@app.delete("/api/playlists/{pid}/items/{pos}")
async def api_playlist_item_delete(pid: str, pos: int, request: Request):
    """从歌单里删掉一首（不删歌曲本身和缓存）。"""
    owner = require_user(request)["id"]
    if not playlist_row(pid, owner):
        raise HTTPException(404, "没有这个歌单")
    with db() as conn:
        cur = conn.execute(
            "DELETE FROM playlist_items WHERE playlist_id=? AND pos=?", (pid, pos))
        if cur.rowcount == 0:
            raise HTTPException(404, "歌单里没有这个位置")
        total = conn.execute(
            "SELECT COUNT(*) c FROM playlist_items WHERE playlist_id=?", (pid,),
        ).fetchone()["c"]
        matched = conn.execute(
            "SELECT COUNT(*) c FROM playlist_items "
            "WHERE playlist_id=? AND song_id<>''", (pid,),
        ).fetchone()["c"]
        status = "ready" if matched >= total else "partial"
        conn.execute(
            "UPDATE playlists SET track_count=?, matched=?, status=?, updated_at=? "
            "WHERE id=?", (total, matched, status, int(time.time()), pid))
    return {"ok": True, "matched": matched, "total": total}


@app.post("/api/playlists/{pid}/reorder")
async def api_playlist_reorder(pid: str, payload: dict, request: Request):
    """拖拽排序：按传入的 pos 顺序重新编号。"""
    owner = require_user(request)["id"]
    if not playlist_row(pid, owner):
        raise HTTPException(404, "没有这个歌单")
    order = payload.get("order") or []
    if not isinstance(order, list) or not order:
        raise HTTPException(400, "排序数据不对")
    with db() as conn:
        existing = {r["pos"] for r in conn.execute(
            "SELECT pos FROM playlist_items WHERE playlist_id=?", (pid,))}
        if set(order) != existing or len(order) != len(existing):
            raise HTTPException(400, "排序数据和歌单对不上，刷新再试")
        # 先挪到负数区避免主键冲突，再写最终顺序
        for i, pos in enumerate(order):
            conn.execute(
                "UPDATE playlist_items SET pos=? WHERE playlist_id=? AND pos=?",
                (-100000 - i, pid, pos))
        for i in range(len(order)):
            conn.execute(
                "UPDATE playlist_items SET pos=? WHERE playlist_id=? AND pos=?",
                (i, pid, -100000 - i))
        conn.execute(
            "UPDATE playlists SET updated_at=? WHERE id=?",
            (int(time.time()), pid))
    return {"ok": True}


@app.post("/api/playlists/{pid}/retry")
async def api_playlist_retry(pid: str, request: Request):
    owner = require_user(request)["id"]
    """重新匹配还没找到音源的曲目。"""
    if not playlist_row(pid, owner):
        raise HTTPException(404, "没有这个歌单")
    if pid in _IMPORT_PROGRESS:
        return {"ok": True, "message": "正在匹配中，稍等"}
    with db() as conn:
        conn.execute(
            "UPDATE playlists SET status='matching', error='', updated_at=? WHERE id=?",
            (int(time.time()), pid),
        )
    start_import_task(pid)
    return {"ok": True, "message": "已重新开始匹配"}


@app.post("/api/playlists/{pid}/favorite")
async def api_playlist_favorite(pid: str, request: Request):
    """把歌单里已匹配的歌一次性加入收藏。"""
    owner = require_user(request)["id"]
    if not playlist_row(pid, owner):
        raise HTTPException(404, "没有这个歌单")
    now = int(time.time())
    with db() as conn:
        ids = [r["song_id"] for r in conn.execute(
            "SELECT song_id FROM playlist_items WHERE playlist_id=? AND song_id<>''", (pid,)
        )]
        conn.executemany(
            "INSERT INTO favorites(song_id, owner, added_at) VALUES(?,?,?) "
            "ON CONFLICT(song_id, owner) DO NOTHING",
            [(sid, owner, now) for sid in ids],
        )
    return {"ok": True, "added": len(ids)}


@app.delete("/api/playlists/{pid}")
async def api_playlist_delete(pid: str, request: Request):
    owner = require_user(request)["id"]
    if not playlist_row(pid, owner):
        raise HTTPException(404, "没有这个歌单")
    with db() as conn:
        conn.execute("DELETE FROM playlist_items WHERE playlist_id=?", (pid,))
        conn.execute("DELETE FROM playlists WHERE id=? AND owner=?", (pid, owner))
    return {"ok": True}


@app.get("/api/favorites")
async def api_favorites(request: Request):
    with db() as conn:
        rows = conn.execute(
            """
            SELECT s.id, s.source, s.name, s.artists, s.album, s.cover, s.duration,
                   s.file_name, s.last_played, f.added_at
            FROM favorites f JOIN songs s ON s.id = f.song_id
            WHERE f.owner = ?
            ORDER BY f.added_at DESC
            """,
            (require_user(request)["id"],),
        ).fetchall()
    return {"songs": [dict(r) for r in rows]}


@app.post("/api/favorites/{song_id}")
async def api_fav_add(song_id: str, request: Request):
    if not song_row(song_id):
        raise HTTPException(404, "先搜索一次这首歌再收藏")
    with db() as conn:
        conn.execute(
            "INSERT INTO favorites(song_id, owner, added_at) VALUES(?,?,?) "
            "ON CONFLICT(song_id, owner) DO NOTHING",
            (song_id, require_user(request)["id"], int(time.time())),
        )
    return {"ok": True, "favorite": True}


@app.delete("/api/favorites/{song_id}")
async def api_fav_del(song_id: str, request: Request):
    with db() as conn:
        conn.execute(
            "DELETE FROM favorites WHERE song_id=? AND owner=?",
            (song_id, require_user(request)["id"]),
        )
    return {"ok": True, "favorite": False}


@app.get("/api/recent")
async def api_recent(request: Request, limit: int = Query(50, ge=1, le=200)):
    owner = require_user(request)["id"]
    with db() as conn:
        rows = conn.execute(
            "SELECT s.id, s.source, s.name, s.artists, s.album, s.cover, "
            "s.duration, s.file_name, h.played_at AS last_played, "
            "EXISTS(SELECT 1 FROM favorites f WHERE f.song_id=s.id AND f.owner=?) "
            "AS favorite "
            "FROM play_history h JOIN songs s ON s.id = h.song_id "
            "WHERE h.user_id=? ORDER BY h.played_at DESC LIMIT ?",
            (owner, owner, limit),
        ).fetchall()
    return {"songs": [dict(r) for r in rows]}


@app.delete("/api/recent/{song_id}")
async def api_recent_delete(song_id: str, request: Request):
    owner = require_user(request)["id"]
    with db() as conn:
        conn.execute(
            "DELETE FROM play_history WHERE user_id=? AND song_id=?",
            (owner, song_id))
    return {"ok": True}


@app.delete("/api/recent")
async def api_recent_clear(request: Request):
    owner = require_user(request)["id"]
    with db() as conn:
        conn.execute("DELETE FROM play_history WHERE user_id=?", (owner,))
    return {"ok": True}


# 热门歌单：网易云 / QQ 音乐公开榜单，分类统一映射，内存缓存 30 分钟
HOT_CATEGORIES = [
    # (显示名, 网易云 cat, QQ categoryId)
    ("全部", "全部", 10000000), ("华语", "华语", 165), ("欧美", "欧美", 167),
    ("日语", "日语", 169), ("韩语", "韩语", 168), ("粤语", "粤语", 166),
    ("流行", "流行", 6), ("摇滚", "摇滚", 11), ("民谣", "民谣", 28),
    ("电子", "电子", 24), ("说唱", "说唱", 153), ("爵士", "爵士", 21),
    ("轻音乐", "轻音乐", 15), ("古风", "古风", 194), ("ACG", "ACG", 39),
    ("治愈", "治愈", 116), ("运动", "运动", 99), ("夜晚", "夜晚", 78),
    ("学习", "学习", 101), ("经典", "经典", 136),
]
_hot_cache: dict = {}


@app.get("/api/hot-playlists")
async def api_hot_playlists(platform: str = "netease", cat: str = "全部",
                            page: int = Query(1, ge=1, le=20)):
    entry = next((c for c in HOT_CATEGORIES if c[0] == cat), HOT_CATEGORIES[0])
    key = (platform, cat, page)
    hit = _hot_cache.get(key)
    if hit and time.time() - hit[0] < 1800:
        return hit[1]
    limit = 24
    offset = (page - 1) * limit
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
    items = []
    try:
        async with httpx.AsyncClient(timeout=12, headers=headers, trust_env=False,
                                     follow_redirects=True) as client:
            if platform == "qq":
                r = await client.get(
                    "https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg",
                    params={"categoryId": entry[2], "sortId": 5,
                            "sin": offset, "ein": offset + limit - 1,
                            "format": "json", "inCharset": "utf8",
                            "outCharset": "utf-8"},
                    headers={"Referer": "https://y.qq.com/"})
                for d in (r.json().get("data") or {}).get("list") or []:
                    items.append({
                        "id": str(d.get("dissid") or ""),
                        "title": d.get("dissname") or "",
                        "cover": d.get("imgurl") or "",
                        "play_count": d.get("listennum") or 0,
                        "track_count": 0,
                        "creator": (d.get("creator") or {}).get("name") or "",
                        "url": f"https://y.qq.com/n/ryqq/playlist/{d.get('dissid')}",
                    })
            else:
                r = await client.get(
                    "https://music.163.com/api/playlist/list",
                    params={"cat": entry[1], "order": "hot",
                            "limit": limit, "offset": offset})
                for d in r.json().get("playlists") or []:
                    items.append({
                        "id": str(d.get("id") or ""),
                        "title": d.get("name") or "",
                        "cover": (d.get("coverImgUrl") or "").split("?")[0],
                        "play_count": d.get("playCount") or 0,
                        "track_count": d.get("trackCount") or 0,
                        "creator": (d.get("creator") or {}).get("nickname") or "",
                        "url": f"https://music.163.com/playlist?id={d.get('id')}",
                    })
    except Exception as exc:
        raise HTTPException(502, f"热门歌单加载失败：{exc.__class__.__name__}")
    result = {"platform": platform, "cat": cat, "page": page,
              "categories": [c[0] for c in HOT_CATEGORIES],
              "playlists": [i for i in items if i["id"] and i["title"]]}
    _hot_cache[key] = (time.time(), result)
    return result


_hot_preview_cache: dict = {}


@app.get("/api/hot-playlists/preview")
async def api_hot_preview(platform: str, id: str):
    """热门歌单预览：只解析曲目列表不导入，结果缓存 1 小时。"""
    if platform not in ("netease", "qq") or not id.isdigit():
        raise HTTPException(400, "参数不对")
    key = (platform, id)
    hit = _hot_preview_cache.get(key)
    if hit and time.time() - hit[0] < 3600:
        return hit[1]
    try:
        parsed = (await plimport.parse_netease(id) if platform == "netease"
                  else await plimport.parse_qq(id))
    except Exception as exc:
        raise HTTPException(502, f"歌单解析失败：{exc.__class__.__name__}")
    result = {
        "platform": platform, "id": id, "title": parsed.title,
        "cover": parsed.cover, "subtitle": parsed.subtitle,
        "tracks": [{"title": tr.title, "artists": tr.artists,
                    "album": tr.album, "duration": tr.duration,
                    "cover": tr.cover}
                   for tr in parsed.tracks],
    }
    _hot_preview_cache[key] = (time.time(), result)
    return result


@app.get("/api/stats")
async def api_stats(request: Request):
    total = cache_total_bytes()
    try:
        limit = int(get_setting("cache_limit_mb")) * 1024 * 1024
    except ValueError:
        limit = 0
    with db() as conn:
        cached_count = conn.execute(
            "SELECT COUNT(*) c FROM songs WHERE file_name IS NOT NULL"
        ).fetchone()["c"]
        owner = current_owner(request) or ""
        fav_count = conn.execute(
            "SELECT COUNT(*) c FROM favorites WHERE owner=?", (owner,)
        ).fetchone()["c"]
        playlist_count = conn.execute(
            "SELECT COUNT(*) c FROM playlists WHERE owner=?", (owner,)
        ).fetchone()["c"]
    return {
        "cache_bytes": total,
        "cache_limit_bytes": limit,
        "cached_count": cached_count,
        "favorite_count": fav_count,
        "playlist_count": playlist_count,
        "prefetch": dict(_prefetch_state),
    }


@app.get("/api/settings")
async def api_settings_get():
    return {
        "quality": get_setting("quality"),
        "cache_limit_mb": get_setting("cache_limit_mb"),
        "source_service": YY_BASE,
    }


@app.post("/api/settings")
async def api_settings_set(payload: dict, request: Request):
    require_admin(request)
    if "quality" in payload and payload["quality"] in BR_BY_QUALITY:
        set_setting("quality", payload["quality"])
    if "cache_limit_mb" in payload:
        set_setting("cache_limit_mb", str(int(payload["cache_limit_mb"])))
    return await api_settings_get()


@app.post("/api/cache/clear")
async def api_cache_clear(request: Request):
    require_admin(request)
    removed = 0
    with db() as conn:
        rows = conn.execute(
            "SELECT id, file_name FROM songs WHERE file_name IS NOT NULL"
        ).fetchall()
        # 收藏的和歌单里的都算「有人在用」，清缓存时保留（缓存按歌共享，不分用户）
        favs = {r["song_id"] for r in conn.execute(
            "SELECT song_id FROM favorites WHERE song_id<>'' "
            "UNION SELECT song_id FROM playlist_items WHERE song_id<>''"
        )}
        for row in rows:
            if row["id"] in favs:
                continue
            p = CACHE_DIR / row["file_name"]
            if p.exists():
                p.unlink(missing_ok=True)
                removed += 1
            conn.execute(
                "UPDATE songs SET file_name=NULL, file_size=0, bitrate=0 WHERE id=?", (row["id"],)
            )
    return {"ok": True, "removed": removed}


@app.get("/")
async def index():
    return FileResponse(STATIC_DIR / "index.html")



@app.middleware("http")
async def cache_headers(request, call_next):
    """带 ?v= 版本号的静态文件长缓存，刷新不再逐个重验；
    首页不缓存，保证新版本号能被及时拿到。"""
    response = await call_next(request)
    if request.url.path.startswith("/static/") and "v" in request.query_params:
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif request.url.path == "/":
        response.headers["Cache-Control"] = "no-cache"
    return response

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
