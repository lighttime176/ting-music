"""外部歌单 / 收藏夹解析。

职责单一：把「分享链接 / 分享文本」变成统一的曲目清单 (ParsedPlaylist)。
不碰音源匹配、不碰缓存 —— 那些在 app.py 里做，因为要复用音源与落盘逻辑。

支持：
  · 网易云音乐 歌单      music.163.com/playlist?id=xxx、163cn.tv 短链
  · QQ 音乐     歌单      y.qq.com/n/ryqq/playlist/xxx、taoge.html?id=xxx、c6.y.qq.com 短链
  · 酷狗音乐    歌单      kugou.com/yy/special/single/xxx.html
  · Bilibili   收藏夹     space.bilibili.com/<mid>/favlist?fid=xxx、bilibili.com/list/<mid>?sid=xxx

各平台都只读公开数据，全程免登录。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Optional

import httpx

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

PLATFORM_NAMES = {
    "netease": "网易云音乐",
    "qq": "QQ 音乐",
    "kugou": "酷狗音乐",
    "kuwo": "酷我音乐",
    "bili": "B站收藏夹",
}


@dataclass
class Track:
    """歌单里的一条原始记录（还没匹配到音源）。"""
    title: str
    artists: str = ""
    album: str = ""
    duration: int = 0          # 毫秒
    extra: str = ""            # 平台内标识：网易云 songId / QQ songmid / 酷狗 hash / B站 bvid
    cover: str = ""            # 单曲（专辑）封面原图链，热门预览行用；没有就空


@dataclass
class ParsedPlaylist:
    platform: str
    source_id: str
    title: str
    subtitle: str = ""
    cover: str = ""
    source_url: str = ""
    tracks: list[Track] = field(default_factory=list)


class ParseError(Exception):
    """解析失败，message 直接展示给用户。"""


# --------------------------------------------------------------------------
# 链接识别
# --------------------------------------------------------------------------
URL_RE = re.compile(r"https?://[^\s<>\"'，。、]+")

_PATTERNS = (
    # (平台, 正则, 说明) —— 越具体的放前面
    ("netease", re.compile(r"music\.163\.com/(?:#/)?(?:m/)?playlist[/?].*?[?&]?id=(\d+)"), ""),
    ("netease", re.compile(r"music\.163\.com/playlist/(\d+)"), ""),
    ("netease", re.compile(r"[?&]id=(\d+).*?music\.163\.com"), ""),
    ("qq", re.compile(r"y\.qq\.com/n/(?:ryqq|yqq)/playlist/(\d+)"), ""),
    ("qq", re.compile(r"taoge\.html\?id=(\d+)"), ""),
    ("qq", re.compile(r"y\.qq\.com/.*?[?&]disstid=(\d+)"), ""),
    ("qq", re.compile(r"y\.qq\.com/.*?[?&]id=(\d+)"), ""),
    ("kugou", re.compile(r"kugou\.com/yy/special/single/(\d+)"), ""),
    ("kugou", re.compile(r"kugou\.com/.*?[?&]specialid=(\d+)"), ""),
    ("kugou", re.compile(r"kugou\.com/plist/list/(\d+)"), ""),
    ("kuwo", re.compile(r"kuwo\.cn/playlist_detail/(\d+)"), ""),
    ("kuwo", re.compile(r"kuwo\.cn/.*?[?&]pid=(\d+)"), ""),
    ("bili", re.compile(r"space\.bilibili\.com/(\d+)/favlist.*?[?&]fid=(\d+)"), "mid"),
    ("bili", re.compile(r"bilibili\.com/list/(\d+).*?[?&]sid=(\d+)"), "mid"),
    ("bili", re.compile(r"bilibili\.com/medialist/detail/ml(\d+)"), ""),
    ("bili", re.compile(r"bilibili\.com/.*?[?&]fid=(\d+)"), ""),
)

SHORT_HOSTS = ("163cn.tv", "c6.y.qq.com", "i.y.qq.com", "y.qq.com/share", "b23.tv", "m.kugou.com/share")


def detect(text: str) -> tuple[str, str, dict]:
    """从任意分享文本里认出平台与 id，返回 (platform, source_id, extra)。"""
    raw = (text or "").strip()
    if not raw:
        raise ParseError("请粘贴歌单链接")

    urls = URL_RE.findall(raw) or [raw]
    for url in urls:
        for platform, pattern, flag in _PATTERNS:
            m = pattern.search(url)
            if not m:
                continue
            groups = [g for g in m.groups() if g]
            if flag == "mid" and len(groups) >= 2:
                return platform, groups[1], {"mid": groups[0], "url": url}
            # 网易云的 playlist?id= 需要额外确认，避免把歌曲页当成歌单
            if platform == "netease" and "song" in url and "id=" in url:
                continue
            return platform, groups[-1], {"url": url}

    if "163cn.tv" in raw:
        raise ParseError("网易云短链需要展开，请直接复制完整歌单链接")
    raise ParseError("没认出这个链接，目前支持网易云、QQ 音乐、酷狗、B站收藏夹的歌单")


# --------------------------------------------------------------------------
# HTTP 工具
# --------------------------------------------------------------------------
def _client(**kw) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        headers={"User-Agent": UA},
        timeout=httpx.Timeout(20.0, connect=10.0),
        follow_redirects=True,
        **kw,
    )


async def _expand_short(url: str) -> str:
    """短链跟随重定向，拿到真实地址。"""
    try:
        async with _client() as c:
            r = await c.get(url)
            return str(r.url)
    except httpx.HTTPError:
        return url


# --------------------------------------------------------------------------
# 网易云
# --------------------------------------------------------------------------
def _netease_cover(url: str) -> str:
    if not url:
        return ""
    return re.sub(r"\?.*$", "", url) + "?param=300y300"


async def parse_netease(pid: str) -> ParsedPlaylist:
    async with _client() as c:
        try:
            r = await c.get(
                f"https://music.163.com/api/v6/playlist/detail?id={pid}&n=1000",
                headers={"Referer": "https://music.163.com/"},
            )
            data = r.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise ParseError(f"网易云歌单打不开（{exc.__class__.__name__}）") from exc

    pl = data.get("playlist") or {}
    if not pl:
        raise ParseError("网易云没有返回歌单信息，可能歌单已删除或仅自己可见")

    tracks: list[Track] = []
    for t in pl.get("tracks") or []:
        tracks.append(Track(
            title=t.get("name") or "",
            artists="、".join(a.get("name") or "" for a in (t.get("ar") or []) if a.get("name")),
            album=(t.get("al") or {}).get("name") or "",
            cover=((t.get("al") or {}).get("picUrl") or "").split("?")[0],
            duration=int(t.get("dt") or 0),
            extra=str(t.get("id") or ""),
        ))

    total = int(pl.get("trackCount") or 0)
    # 超过 1000 首（或 tracks 被省略）时，用 trackIds 补全
    if len(tracks) < total and pl.get("trackIds"):
        ids = [str(x.get("id")) for x in pl["trackIds"] if x.get("id")]
        known = {t.extra for t in tracks}
        missing = [i for i in ids if i not in known][:1000]
        for i in range(0, len(missing), 200):
            batch = missing[i:i + 200]
            try:
                async with _client() as c:
                    r = await c.get(
                        "https://music.163.com/api/song/detail",
                        params={"ids": json.dumps(batch), "n": len(batch)},
                        headers={"Referer": "https://music.163.com/"},
                    )
                    songs = r.json().get("songs") or []
            except (httpx.HTTPError, ValueError):
                break
            for s in songs:
                tracks.append(Track(
                    title=s.get("name") or "",
                    artists="、".join(a.get("name") or "" for a in (s.get("artists") or []) if a.get("name")),
                    album=(s.get("album") or {}).get("name") or "",
                    cover=((s.get("album") or {}).get("picUrl") or "").split("?")[0],
                    duration=int(s.get("duration") or 0),
                    extra=str(s.get("id") or ""),
                ))

    if not tracks:
        raise ParseError("这个网易云歌单是空的")

    return ParsedPlaylist(
        platform="netease",
        source_id=pid,
        title=pl.get("name") or "网易云歌单",
        subtitle=f"网易云音乐 · {len(tracks)} 首",
        cover=_netease_cover(pl.get("coverImgUrl") or ""),
        tracks=tracks,
    )


# --------------------------------------------------------------------------
# QQ 音乐
# --------------------------------------------------------------------------
async def parse_qq(disstid: str) -> ParsedPlaylist:
    """QQ 的 uniform_get_Dissinfo 一页最多 30 首，按 song_begin 翻页。"""
    tracks: list[Track] = []
    title = ""
    cover = ""
    total = 0
    begin = 0

    while begin < 3000:
        payload = {
            "req_0": {
                "module": "music.srfDissInfo.aiDissInfo",
                "method": "uniform_get_Dissinfo",
                "param": {
                    "disstid": int(disstid),
                    "enc_host_uin": "",
                    "tag": 1,
                    "userinfo": 1,
                    "song_begin": begin,
                    "song_num": 30,
                },
            }
        }
        try:
            async with _client() as c:
                r = await c.get(
                    "https://u.y.qq.com/cgi-bin/musicu.fcg",
                    params={"format": "json", "data": json.dumps(payload, ensure_ascii=False)},
                    headers={"Referer": "https://y.qq.com/"},
                )
                data = ((r.json().get("req_0") or {}).get("data")) or {}
        except (httpx.HTTPError, ValueError) as exc:
            if not tracks:
                raise ParseError(f"QQ 音乐歌单打不开（{exc.__class__.__name__}）") from exc
            break

        info = data.get("dirinfo") or {}
        if not title:
            title = info.get("title") or ""
            cover = info.get("picurl") or info.get("picurl2") or ""
        total = int(info.get("songnum") or 0)

        songs = data.get("songlist") or []
        if not songs:
            break
        for s in songs:
            amid = str((s.get("album") or {}).get("mid") or "")
            tracks.append(Track(
                title=s.get("title") or s.get("name") or "",
                artists="、".join(x.get("name") or "" for x in (s.get("singer") or []) if x.get("name")),
                album=(s.get("album") or {}).get("name") or "",
                cover=(f"https://y.gtimg.cn/music/photo_new/T002R90x90M000{amid}.jpg"
                       if amid.isalnum() else ""),
                duration=int(s.get("interval") or 0) * 1000,
                extra=str(s.get("mid") or s.get("id") or ""),
            ))
        begin += len(songs)
        if total and begin >= total:
            break

    if not tracks:
        raise ParseError("这个 QQ 音乐歌单是空的，或需要登录才能查看")

    return ParsedPlaylist(
        platform="qq",
        source_id=disstid,
        title=title or "QQ 音乐歌单",
        subtitle=f"QQ 音乐 · {len(tracks)} 首",
        cover=cover,
        tracks=tracks,
    )


# --------------------------------------------------------------------------
# 酷狗音乐
# --------------------------------------------------------------------------
async def parse_kugou(specialid: str) -> ParsedPlaylist:
    tracks: list[Track] = []
    title = ""
    cover = ""
    total = 0
    page = 1

    # 酷狗 CDN 的证书链不完整，单独关掉校验（只读公开歌单，不涉及凭证）
    async with _client(verify=False) as c:
        try:
            r = await c.get(
                "https://mobilecdn.kugou.com/api/v3/special/info",
                params={"specialid": specialid},
            )
            info = (r.json().get("data") or {})
            title = info.get("specialname") or ""
            # 酷狗封面模板里带 {size} 占位符，不替换会 404
            cover = (info.get("imgurl") or "").replace("{size}", "300")
            total = int(info.get("songcount") or 0)
        except (httpx.HTTPError, ValueError):
            pass

        while page <= 50:
            try:
                r = await c.get(
                    "https://mobilecdn.kugou.com/api/v3/special/song",
                    params={"specialid": specialid, "page": page, "pagesize": 100},
                )
                data = r.json().get("data") or {}
            except (httpx.HTTPError, ValueError) as exc:
                if not tracks:
                    raise ParseError(f"酷狗歌单打不开（{exc.__class__.__name__}）") from exc
                break
            items = data.get("info") or []
            if not items:
                break
            for s in items:
                filename = (s.get("filename") or "").strip()
                # filename 通常是「歌手 - 歌名 (后缀)」；singername 有空值，得从这里兜
                if " - " in filename:
                    singer, _, name = filename.partition(" - ")
                    name = name.strip() or filename
                    singer = (s.get("singername") or singer).strip()
                else:
                    name = filename
                    singer = (s.get("singername") or "").strip()
                tracks.append(Track(
                    title=name,
                    artists=singer,
                    album=(s.get("album_name") or "").strip(),
                    duration=int(s.get("duration") or 0) * 1000,
                    extra=str(s.get("hash") or ""),
                ))
            page += 1
            if total and len(tracks) >= total:
                break

    if not tracks:
        raise ParseError("这个酷狗歌单是空的")

    return ParsedPlaylist(
        platform="kugou",
        source_id=specialid,
        title=title or "酷狗歌单",
        subtitle=f"酷狗音乐 · {len(tracks)} 首",
        cover=cover,
        tracks=tracks,
    )


# --------------------------------------------------------------------------
# Bilibili 收藏夹
# --------------------------------------------------------------------------
# 视频标题里的噪音，匹配音源之前先洗掉，否则搜不到
_BILI_NOISE = re.compile(
    r"[【\[（(][^】\]）)]{0,24}[】\]）)]"
    r"|(?:4K|8K|1080P|720P|HDR|高音质|无损|动态歌词|歌词版|完整版|官方MV|官方版|MV|"
    r"纯享|重制|修复|收藏|合辑|合集|现场|Live|live|翻唱|cover|Cover|"
    r"演唱会|音乐会|巡回|音乐节|直拍|饭拍|舞台|字幕|杜比|蓝光|试听|原唱|原版|原曲|"
    r"超清|高清|母带|解说|翻弹|改编|串烧|加速|降速|片段|"
    r"(?:19|20)\d{2}年?)"
)


_SPLIT_ARTIST = re.compile(r"\s+[-–—]\s+")


def guess_artist(title: str) -> str:
    """从「歌手 - 歌名」这种 B 站常见标题里猜出歌手，猜不出返回空。

    UP 主名字经常不是歌手（例如「哔哩哔哩弹幕网」），拿它去筛反而更差。
    """
    parts = _SPLIT_ARTIST.split(title, maxsplit=1)
    if len(parts) == 2:
        head = parts[0].strip()
        if 0 < len(head) <= 20:
            return head
    return ""


def clean_bili_title(title: str) -> str:
    """把「周杰伦《晴天》官方MV 4K修复」洗成「周杰伦 晴天」。"""
    t = _BILI_NOISE.sub(" ", title or "")
    # B站标题常把系列名挂在竖线后面：「歌名 | 某某企划」，只留前半段
    t = t.split("|")[0].split("｜")[0]
    t = re.sub(r"[《》「」『』]", " ", t)
    t = re.sub(r"\s+", " ", t).strip(" -_|·")
    return t


async def parse_bili(media_id: str, mid: str = "") -> ParsedPlaylist:
    tracks: list[Track] = []
    title = ""
    cover = ""
    total = 0
    pn = 1

    async with _client() as c:
        while pn <= 50:
            referer = (
                f"https://www.bilibili.com/list/{mid}?sid={media_id}" if mid
                else f"https://www.bilibili.com/medialist/detail/ml{media_id}"
            )
            try:
                r = await c.get(
                    "https://api.bilibili.com/x/v3/fav/resource/list",
                    params={"media_id": media_id, "pn": pn, "ps": 20, "platform": "web"},
                    headers={"Referer": referer},
                )
                body = r.json()
            except (httpx.HTTPError, ValueError) as exc:
                if not tracks:
                    raise ParseError(f"B站收藏夹打不开（{exc.__class__.__name__}）") from exc
                break

            if body.get("code") != 0:
                msg = body.get("message") or ""
                if body.get("code") in (-403, -404, 403, 404):
                    raise ParseError("这个收藏夹不公开，或链接里的 fid 不对")
                if not tracks:
                    raise ParseError(f"B站返回错误：{msg or body.get('code')}")
                break

            data = body.get("data") or {}
            info = data.get("info") or {}
            if not title:
                title = info.get("title") or ""
                cover = info.get("cover") or ""
                total = int(info.get("media_count") or 0)

            medias = data.get("medias") or []
            if not medias:
                break
            for m in medias:
                # type 2 = 视频；已失效的条目 title 是「已失效视频」
                if m.get("type") not in (2, 21) or not m.get("bvid"):
                    continue
                raw_title = (m.get("title") or "").strip()
                if not raw_title or "已失效" in raw_title:
                    continue
                cleaned = clean_bili_title(raw_title) or raw_title
                # 标题原样保留（「歌手 - 歌名」本身就是最好的搜索词），
                # 歌手名只用来显示和给匹配排序做提示，不硬拆。
                artist = guess_artist(cleaned) or (m.get("upper") or {}).get("name") or ""
                tracks.append(Track(
                    title=cleaned,
                    artists=artist,
                    album=raw_title,          # 保留原视频标题，界面上看得出是哪个视频
                    duration=int(m.get("duration") or 0) * 1000,
                    extra=str(m.get("bvid") or ""),
                ))

            pn += 1
            if not data.get("has_more"):
                break
            if total and len(tracks) >= total:
                break

    if not tracks:
        raise ParseError("这个收藏夹里没有可导入的视频")

    return ParsedPlaylist(
        platform="bili",
        source_id=media_id,
        title=title or "B站收藏夹",
        subtitle=f"B站收藏夹 · {len(tracks)} 个视频",
        cover=cover,
        tracks=tracks,
    )


# --------------------------------------------------------------------------
# 统一入口
# --------------------------------------------------------------------------
async def parse(text: str) -> ParsedPlaylist:
    """把分享链接/文本解析成统一的歌单结构。"""
    platform, source_id, extra = detect(text)

    if platform in ("netease", "qq", "kugou", "kuwo") and source_id and not source_id.isdigit():
        raise ParseError("链接里的歌单 id 不对")

    if platform == "netease":
        result = await parse_netease(source_id)
    elif platform == "qq":
        result = await parse_qq(source_id)
    elif platform == "kugou":
        result = await parse_kugou(source_id)
    elif platform == "kuwo":
        raise ParseError("酷我歌单暂不支持（接口要登录 token），请用网易云 / QQ / 酷狗 / B站")
    elif platform == "bili":
        result = await parse_bili(source_id, extra.get("mid", ""))
    else:
        raise ParseError("暂时不支持这个平台")

    result.source_url = extra.get("url") or ""
    # 去重（同平台同一个条目可能出现多条；带上 extra 是为了别把不同 bvid 的视频合并）
    seen: set[tuple[str, str, str]] = set()
    uniq: list[Track] = []
    for t in result.tracks:
        key = (t.title, t.artists, t.extra)
        if key in seen:
            continue
        seen.add(key)
        uniq.append(t)
    result.tracks = uniq

    # 数量按去重后的实际条数写，别用平台报的（经常和实际不一致）
    unit = "个视频" if result.platform == "bili" else "首"
    result.subtitle = f"{PLATFORM_NAMES.get(result.platform, '')} · {len(uniq)} {unit}"
    return result
