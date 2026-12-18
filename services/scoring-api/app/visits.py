"""Anonymous visit analytics storage backed by SQLite.

只保存匿名访问统计所需的最小字段：
- 时间（UTC 与北京时间）
- 页面路径、标题、来源页
- 匿名 visitor_id / session_id（前端随机生成）
- 语言、时区、视口/屏幕尺寸
- 浏览器/操作系统/设备类型与可选国家代码
- 访问来源 IP（完整地址，仅通过管理查询接口返回）
- 页面/功能使用事件与停留时长（usage_events 表；panel_view / panel_duration / page_duration / action）

不保存账号、邮箱或摄像头内容。
"""

from __future__ import annotations

import ipaddress
import os
import re
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

CST = timezone(timedelta(hours=8))
_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,100}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _default_db_path() -> Path:
    explicit = os.getenv("SLU_VISIT_DB_PATH", "").strip()
    if explicit:
        return Path(explicit)
    output_root = os.getenv("SLU_SCORING_OUTPUT_ROOT", "").strip()
    if output_root:
        return Path(output_root) / "visits.sqlite3"
    return Path(__file__).resolve().parents[3] / "work" / "generated" / "scoring-api" / "visits.sqlite3"


def _clean_text(value: Any, max_len: int) -> str:
    text = _CONTROL_RE.sub(" ", str(value or "")).strip()
    return text[:max_len]


def _clean_id(value: Any) -> str:
    text = str(value or "").strip()
    return text if _ID_RE.fullmatch(text) else ""


def _clean_path(value: Any) -> str:
    text = _clean_text(value, 500)
    if not text:
        return "/"
    if text.startswith("http://") or text.startswith("https://"):
        text = urlsplit(text).path or "/"
    else:
        text = urlsplit(text).path or "/"
    if not text.startswith("/"):
        text = "/" + text
    return text[:300]


def _clean_referrer(value: Any) -> str:
    text = _clean_text(value, 500)
    if not text:
        return ""
    try:
        parsed = urlsplit(text)
    except ValueError:
        return ""
    if not parsed.scheme or not parsed.netloc:
        return ""
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path}"[:300]


def _clean_ip(value: Any) -> str:
    text = _clean_text(value, 64)
    if not text:
        return ""
    try:
        return str(ipaddress.ip_address(text))
    except ValueError:
        return ""


def _parse_user_agent(user_agent: str) -> dict[str, str]:
    ua = _clean_text(user_agent, 500)
    lowered = ua.lower()
    if "edg/" in lowered or "edgios/" in lowered or "edga/" in lowered:
        browser = "Edge"
    elif "firefox/" in lowered or "fxios/" in lowered:
        browser = "Firefox"
    elif "chrome/" in lowered or "crios/" in lowered:
        browser = "Chrome"
    elif "safari/" in lowered:
        browser = "Safari"
    else:
        browser = "Other"

    if "windows" in lowered:
        os_name = "Windows"
    elif "iphone" in lowered or "ipad" in lowered or "ipod" in lowered:
        os_name = "iOS"
    elif "android" in lowered:
        os_name = "Android"
    elif "mac os x" in lowered or "macintosh" in lowered:
        os_name = "macOS"
    elif "linux" in lowered:
        os_name = "Linux"
    else:
        os_name = "Other"

    if "ipad" in lowered or "tablet" in lowered:
        device = "tablet"
    elif "mobi" in lowered or "iphone" in lowered or "android" in lowered:
        device = "mobile"
    else:
        device = "desktop"

    return {"browser": browser, "os": os_name, "device": device}


class VisitStore:
    def __init__(self, db_path: str | Path | None = None) -> None:
        self.db_path = Path(db_path) if db_path else _default_db_path()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.db_path, timeout=10.0)
        connection.row_factory = sqlite3.Row
        return connection

    def _init_schema(self) -> None:
        with self._lock, self._connect() as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS visits (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts_utc TEXT NOT NULL,
                    ts_cst TEXT NOT NULL,
                    path TEXT NOT NULL,
                    title TEXT NOT NULL DEFAULT '',
                    referrer TEXT NOT NULL DEFAULT '',
                    visitor_id TEXT NOT NULL DEFAULT '',
                    session_id TEXT NOT NULL DEFAULT '',
                    language TEXT NOT NULL DEFAULT '',
                    timezone TEXT NOT NULL DEFAULT '',
                    viewport TEXT NOT NULL DEFAULT '',
                    screen TEXT NOT NULL DEFAULT '',
                    browser TEXT NOT NULL DEFAULT '',
                    os TEXT NOT NULL DEFAULT '',
                    device TEXT NOT NULL DEFAULT '',
                    country TEXT NOT NULL DEFAULT '',
                    ip TEXT NOT NULL DEFAULT '',
                    duration_ms INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            existing_columns = {
                str(row["name"])
                for row in connection.execute("PRAGMA table_info(visits)").fetchall()
            }
            if "ip" not in existing_columns:
                connection.execute("ALTER TABLE visits ADD COLUMN ip TEXT NOT NULL DEFAULT ''")
            if "duration_ms" not in existing_columns:
                connection.execute("ALTER TABLE visits ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_visits_ts_utc ON visits (ts_utc)")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_visits_visitor ON visits (visitor_id)")
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS usage_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts_utc TEXT NOT NULL,
                    ts_cst TEXT NOT NULL,
                    visitor_id TEXT NOT NULL DEFAULT '',
                    session_id TEXT NOT NULL DEFAULT '',
                    event_type TEXT NOT NULL DEFAULT '',
                    name TEXT NOT NULL DEFAULT '',
                    label TEXT NOT NULL DEFAULT '',
                    path TEXT NOT NULL DEFAULT '',
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    ip TEXT NOT NULL DEFAULT ''
                )
                """
            )
            connection.execute("CREATE INDEX IF NOT EXISTS idx_usage_ts_utc ON usage_events (ts_utc)")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_usage_session ON usage_events (session_id)")

    def record(
        self,
        *,
        path: Any,
        title: Any = "",
        referrer: Any = "",
        visitor_id: Any = "",
        session_id: Any = "",
        language: Any = "",
        timezone_name: Any = "",
        viewport: Any = "",
        screen: Any = "",
        user_agent: str = "",
        country: Any = "",
        client_ip: Any = "",
    ) -> dict[str, Any]:
        now_utc = datetime.now(timezone.utc)
        ts_utc = now_utc.isoformat(timespec="seconds")
        ts_cst = now_utc.astimezone(CST).isoformat(timespec="seconds")
        agent = _parse_user_agent(user_agent)
        row = {
            "ts_utc": ts_utc,
            "ts_cst": ts_cst,
            "path": _clean_path(path),
            "title": _clean_text(title, 200),
            "referrer": _clean_referrer(referrer),
            "visitor_id": _clean_id(visitor_id),
            "session_id": _clean_id(session_id),
            "language": _clean_text(language, 40),
            "timezone": _clean_text(timezone_name, 80),
            "viewport": _clean_text(viewport, 40),
            "screen": _clean_text(screen, 40),
            "browser": agent["browser"],
            "os": agent["os"],
            "device": agent["device"],
            "country": _clean_text(country, 16),
            "ip": _clean_ip(client_ip),
        }
        columns = ", ".join(row.keys())
        placeholders = ", ".join("?" for _ in row)
        with self._lock, self._connect() as connection:
            cursor = connection.execute(
                f"INSERT INTO visits ({columns}) VALUES ({placeholders})",
                tuple(row.values()),
            )
            visit_id = int(cursor.lastrowid)
        return {"id": visit_id, **row}

    def record_event(
        self,
        *,
        visitor_id: Any = "",
        session_id: Any = "",
        event_type: Any = "",
        name: Any = "",
        label: Any = "",
        path: Any = "",
        duration_ms: Any = 0,
        client_ip: Any = "",
    ) -> dict[str, Any]:
        now_utc = datetime.now(timezone.utc)
        ts_utc = now_utc.isoformat(timespec="seconds")
        ts_cst = now_utc.astimezone(CST).isoformat(timespec="seconds")
        try:
            duration = max(0, min(int(duration_ms or 0), 86_400_000))
        except (TypeError, ValueError):
            duration = 0
        row = {
            "ts_utc": ts_utc,
            "ts_cst": ts_cst,
            "visitor_id": _clean_id(visitor_id),
            "session_id": _clean_id(session_id),
            "event_type": _clean_text(event_type, 40),
            "name": _clean_text(name, 120),
            "label": _clean_text(label, 120),
            "path": _clean_path(path),
            "duration_ms": duration,
            "ip": _clean_ip(client_ip),
        }
        columns = ", ".join(row.keys())
        placeholders = ", ".join("?" for _ in row)
        with self._lock, self._connect() as connection:
            cursor = connection.execute(
                f"INSERT INTO usage_events ({columns}) VALUES ({placeholders})",
                tuple(row.values()),
            )
            event_id = int(cursor.lastrowid)
        return {"id": event_id, **row}

    def update_visit_duration(
        self,
        *,
        visit_id: int = 0,
        session_id: Any = "",
        duration_ms: Any = 0,
    ) -> None:
        try:
            duration = max(0, min(int(duration_ms or 0), 86_400_000))
        except (TypeError, ValueError):
            return
        if duration <= 0:
            return
        with self._lock, self._connect() as connection:
            if visit_id and visit_id > 0:
                connection.execute(
                    "UPDATE visits SET duration_ms = MAX(duration_ms, ?) WHERE id = ?",
                    (duration, int(visit_id)),
                )
            elif _clean_id(session_id):
                connection.execute(
                    """
                    UPDATE visits SET duration_ms = MAX(duration_ms, ?)
                    WHERE id = (
                        SELECT id FROM visits WHERE session_id = ? ORDER BY id DESC LIMIT 1
                    )
                    """,
                    (duration, _clean_id(session_id)),
                )

    def event_records(self, limit: int = 200, offset: int = 0) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 1000))
        safe_offset = max(0, int(offset))
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM usage_events ORDER BY id DESC LIMIT ? OFFSET ?",
                (safe_limit, safe_offset),
            ).fetchall()
        return [dict(row) for row in rows]

    def restore_snapshot(self, visits: list[dict[str, Any]], usage: list[dict[str, Any]]) -> dict[str, int]:
        """把容器外备份的访问/使用记录合并回当前 SQLite（幂等）。

        优先保留原 id（容器刚重建且 id 空闲时），并按自然键去重，避免重复导入。
        """
        stats = {
            "visits_inserted": 0,
            "visits_skipped": 0,
            "usage_inserted": 0,
            "usage_skipped": 0,
        }
        with self._lock, self._connect() as connection:
            for raw in visits:
                ts_utc = _clean_text(raw.get("ts_utc"), 40)
                if not ts_utc:
                    continue
                ts_cst = _clean_text(raw.get("ts_cst"), 40) or ts_utc
                path = _clean_path(raw.get("path"))
                visitor = _clean_id(raw.get("visitor_id"))
                session = _clean_id(raw.get("session_id"))
                exists = connection.execute(
                    "SELECT 1 FROM visits WHERE ts_utc=? AND visitor_id=? AND session_id=? AND path=? LIMIT 1",
                    (ts_utc, visitor, session, path),
                ).fetchone()
                if exists:
                    stats["visits_skipped"] += 1
                    continue
                try:
                    duration = max(0, min(int(raw.get("duration_ms") or 0), 86_400_000))
                except (TypeError, ValueError):
                    duration = 0
                row = {
                    "ts_utc": ts_utc,
                    "ts_cst": ts_cst,
                    "path": path,
                    "title": _clean_text(raw.get("title"), 200),
                    "referrer": _clean_referrer(raw.get("referrer")),
                    "visitor_id": visitor,
                    "session_id": session,
                    "language": _clean_text(raw.get("language"), 40),
                    "timezone": _clean_text(raw.get("timezone"), 80),
                    "viewport": _clean_text(raw.get("viewport"), 40),
                    "screen": _clean_text(raw.get("screen"), 40),
                    "browser": _clean_text(raw.get("browser"), 20),
                    "os": _clean_text(raw.get("os"), 20),
                    "device": _clean_text(raw.get("device"), 20),
                    "country": _clean_text(raw.get("country"), 16),
                    "ip": _clean_ip(raw.get("ip")),
                    "duration_ms": duration,
                }
                raw_id = raw.get("id")
                use_id = None
                try:
                    if raw_id is not None and int(raw_id) > 0:
                        candidate = int(raw_id)
                        if not connection.execute("SELECT 1 FROM visits WHERE id=?", (candidate,)).fetchone():
                            use_id = candidate
                except (TypeError, ValueError):
                    use_id = None
                if use_id is not None:
                    cols = ["id", *row.keys()]
                    vals = [use_id, *row.values()]
                else:
                    cols = list(row.keys())
                    vals = list(row.values())
                connection.execute(
                    f"INSERT INTO visits ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
                    vals,
                )
                stats["visits_inserted"] += 1

            for raw in usage:
                ts_utc = _clean_text(raw.get("ts_utc"), 40)
                if not ts_utc:
                    continue
                ts_cst = _clean_text(raw.get("ts_cst"), 40) or ts_utc
                visitor = _clean_id(raw.get("visitor_id"))
                session = _clean_id(raw.get("session_id"))
                event_type = _clean_text(raw.get("event_type"), 40)
                name = _clean_text(raw.get("name"), 120)
                try:
                    duration = max(0, min(int(raw.get("duration_ms") or 0), 86_400_000))
                except (TypeError, ValueError):
                    duration = 0
                exists = connection.execute(
                    "SELECT 1 FROM usage_events WHERE ts_utc=? AND visitor_id=? AND session_id=? AND event_type=? AND name=? AND duration_ms=? LIMIT 1",
                    (ts_utc, visitor, session, event_type, name, duration),
                ).fetchone()
                if exists:
                    stats["usage_skipped"] += 1
                    continue
                row = {
                    "ts_utc": ts_utc,
                    "ts_cst": ts_cst,
                    "visitor_id": visitor,
                    "session_id": session,
                    "event_type": event_type,
                    "name": name,
                    "label": _clean_text(raw.get("label"), 120),
                    "path": _clean_path(raw.get("path")),
                    "duration_ms": duration,
                    "ip": _clean_ip(raw.get("ip")),
                }
                raw_id = raw.get("id")
                use_id = None
                try:
                    if raw_id is not None and int(raw_id) > 0:
                        candidate = int(raw_id)
                        if not connection.execute("SELECT 1 FROM usage_events WHERE id=?", (candidate,)).fetchone():
                            use_id = candidate
                except (TypeError, ValueError):
                    use_id = None
                if use_id is not None:
                    cols = ["id", *row.keys()]
                    vals = [use_id, *row.values()]
                else:
                    cols = list(row.keys())
                    vals = list(row.values())
                connection.execute(
                    f"INSERT INTO usage_events ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
                    vals,
                )
                stats["usage_inserted"] += 1
        return stats

    def records(self, limit: int = 100, offset: int = 0) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 1000))
        safe_offset = max(0, int(offset))
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM visits ORDER BY id DESC LIMIT ? OFFSET ?",
                (safe_limit, safe_offset),
            ).fetchall()
        return [dict(row) for row in rows]

    def summary(self) -> dict[str, Any]:
        today_cst = datetime.now(CST).date().isoformat()
        since_7d = (datetime.now(timezone.utc) - timedelta(days=7)).isoformat(timespec="seconds")
        with self._connect() as connection:
            total = connection.execute("SELECT COUNT(*) FROM visits").fetchone()[0]
            unique_visitors = connection.execute(
                "SELECT COUNT(DISTINCT visitor_id) FROM visits WHERE visitor_id != ''"
            ).fetchone()[0]
            unique_sessions = connection.execute(
                "SELECT COUNT(DISTINCT session_id) FROM visits WHERE session_id != ''"
            ).fetchone()[0]
            unique_ips = connection.execute(
                "SELECT COUNT(DISTINCT ip) FROM visits WHERE ip != ''"
            ).fetchone()[0]
            today_views = connection.execute(
                "SELECT COUNT(*) FROM visits WHERE substr(ts_cst, 1, 10) = ?", (today_cst,)
            ).fetchone()[0]
            week_views = connection.execute(
                "SELECT COUNT(*) FROM visits WHERE ts_utc >= ?", (since_7d,)
            ).fetchone()[0]
            latest = connection.execute("SELECT ts_cst FROM visits ORDER BY id DESC LIMIT 1").fetchone()
            daily_rows = connection.execute(
                """
                SELECT substr(ts_cst, 1, 10) AS day, COUNT(*) AS views,
                       COUNT(DISTINCT visitor_id) AS visitors
                FROM visits
                GROUP BY day
                ORDER BY day DESC
                LIMIT 30
                """
            ).fetchall()
            top_paths = connection.execute(
                """
                SELECT path, COUNT(*) AS views
                FROM visits GROUP BY path ORDER BY views DESC, path ASC LIMIT 20
                """
            ).fetchall()
            top_referrers = connection.execute(
                """
                SELECT CASE WHEN referrer = '' THEN '(direct)' ELSE referrer END AS referrer,
                       COUNT(*) AS views
                FROM visits GROUP BY referrer ORDER BY views DESC LIMIT 20
                """
            ).fetchall()
            devices = connection.execute(
                "SELECT device, COUNT(*) AS views FROM visits GROUP BY device ORDER BY views DESC"
            ).fetchall()
            usage_count = connection.execute("SELECT COUNT(*) FROM usage_events").fetchone()[0]
            total_duration_ms = connection.execute(
                "SELECT COALESCE(SUM(duration_ms), 0) FROM usage_events WHERE event_type = 'page_duration'"
            ).fetchone()[0]
            duration_sessions = connection.execute(
                "SELECT COUNT(DISTINCT session_id) FROM usage_events WHERE event_type = 'page_duration'"
            ).fetchone()[0]
            panel_rows = connection.execute(
                """
                SELECT name, COALESCE(MAX(label), '') AS label,
                       SUM(CASE WHEN event_type = 'panel_view' THEN 1 ELSE 0 END) AS views,
                       SUM(CASE WHEN event_type = 'panel_duration' THEN duration_ms ELSE 0 END) AS total_ms,
                       SUM(CASE WHEN event_type = 'panel_duration' THEN 1 ELSE 0 END) AS duration_events
                FROM usage_events
                WHERE event_type IN ('panel_view', 'panel_duration')
                GROUP BY name
                ORDER BY total_ms DESC, views DESC
                LIMIT 30
                """
            ).fetchall()
            action_rows = connection.execute(
                """
                SELECT name, COUNT(*) AS clicks
                FROM usage_events
                WHERE event_type = 'action'
                GROUP BY name
                ORDER BY clicks DESC, name ASC
                LIMIT 30
                """
            ).fetchall()
        panels = []
        for row in panel_rows:
            item = dict(row)
            duration_events = int(item.get("duration_events") or 0)
            total_ms = int(item.get("total_ms") or 0)
            panels.append(
                {
                    "name": item.get("name") or "",
                    "label": item.get("label") or "",
                    "views": int(item.get("views") or 0),
                    "total_ms": total_ms,
                    "total_sec": round(total_ms / 1000.0, 1),
                    "avg_sec": round(total_ms / 1000.0 / duration_events, 1) if duration_events else 0,
                }
            )
        total_sec = round(float(total_duration_ms) / 1000.0, 1)
        avg_sec = round(float(total_duration_ms) / 1000.0 / max(1, int(duration_sessions)), 1)
        return {
            "usage_events": int(usage_count),
            "total_duration_sec": total_sec,
            "avg_session_duration_sec": avg_sec,
            "top_panels": panels,
            "top_actions": [dict(row) for row in action_rows],
            "total_views": int(total),
            "unique_visitors": int(unique_visitors),
            "unique_sessions": int(unique_sessions),
            "unique_ips": int(unique_ips),
            "today_cst": today_cst,
            "today_views": int(today_views),
            "last_7d_views": int(week_views),
            "latest_at_cst": latest["ts_cst"] if latest else None,
            "generated_at_cst": datetime.now(CST).isoformat(timespec="seconds"),
            "daily": [dict(row) for row in daily_rows],
            "top_paths": [dict(row) for row in top_paths],
            "top_referrers": [dict(row) for row in top_referrers],
            "devices": [dict(row) for row in devices],
        }
