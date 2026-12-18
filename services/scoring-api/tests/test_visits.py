from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from app.visits import VisitStore


class VisitStoreTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.store = VisitStore(Path(self.tmp.name) / "visits.sqlite3")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_record_summary_and_records(self) -> None:
        first = self.store.record(
            path="/index.html?token=secret",
            title="手语小宇宙",
            referrer="https://example.com/a?x=1",
            visitor_id="anon-1",
            session_id="sess-1",
            language="zh-CN",
            timezone_name="Asia/Shanghai",
            viewport="1440x900",
            screen="1920x1080",
            user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36",
            client_ip="203.0.113.10",
        )
        second = self.store.record(path="/", user_agent="Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile Safari/604.1")
        self.assertEqual(first["path"], "/index.html")
        self.assertEqual(first["referrer"], "https://example.com/a")
        self.assertEqual(first["browser"], "Chrome")
        self.assertEqual(first["os"], "Windows")
        self.assertEqual(second["device"], "mobile")
        summary = self.store.summary()
        self.assertEqual(summary["total_views"], 2)
        self.assertEqual(summary["unique_visitors"], 1)
        records = self.store.records(limit=10)
        self.assertEqual(len(records), 2)
        self.assertEqual(records[0]["id"], 2)
        self.assertEqual(records[1]["ip"], "203.0.113.10")

    def test_usage_events_and_durations(self) -> None:
        visit = self.store.record(
            path="/index.html",
            visitor_id="anon-1",
            session_id="sess-1",
            client_ip="203.0.113.10",
        )
        self.store.record_event(
            visitor_id="anon-1",
            session_id="sess-1",
            event_type="panel_view",
            name="interactive-learning",
            label="互动学习实验室",
            path="/index.html",
            client_ip="203.0.113.10",
        )
        self.store.record_event(
            visitor_id="anon-1",
            session_id="sess-1",
            event_type="panel_duration",
            name="interactive-learning",
            label="互动学习实验室",
            path="/index.html",
            duration_ms=12000,
            client_ip="203.0.113.10",
        )
        self.store.record_event(
            visitor_id="anon-1",
            session_id="sess-1",
            event_type="page_duration",
            name="page",
            label="手语小宇宙",
            path="/index.html",
            duration_ms=15000,
            client_ip="203.0.113.10",
        )
        self.store.record_event(
            visitor_id="anon-1",
            session_id="sess-1",
            event_type="action",
            name="Start camera scoring",
            label="interactive-learning",
            path="/index.html",
        )
        self.store.update_visit_duration(visit_id=visit["id"], duration_ms=15000)
        summary = self.store.summary()
        self.assertEqual(summary["usage_events"], 4)
        self.assertEqual(summary["total_duration_sec"], 15.0)
        self.assertEqual(summary["avg_session_duration_sec"], 15.0)
        panels = {item["name"]: item for item in summary["top_panels"]}
        self.assertEqual(panels["interactive-learning"]["views"], 1)
        self.assertEqual(panels["interactive-learning"]["total_sec"], 12.0)
        self.assertEqual(summary["top_actions"][0]["name"], "Start camera scoring")
        events = self.store.event_records(limit=10)
        self.assertEqual(len(events), 4)
        self.assertEqual(events[0]["event_type"], "action")
        records = self.store.records(limit=10)
        self.assertEqual(records[0]["duration_ms"], 15000)
        self.assertEqual(events[-1]["ip"], "203.0.113.10")

    def test_restore_snapshot_is_idempotent(self) -> None:
        v = self.store.record(path="/index.html", visitor_id="anon-1", session_id="sess-1", client_ip="1.2.3.4")
        e = self.store.record_event(visitor_id="anon-1", session_id="sess-1", event_type="panel_view", name="splash", path="/index.html", client_ip="1.2.3.4")
        snapshot_visits = self.store.records(limit=10)
        snapshot_usage = self.store.event_records(limit=10)
        # Simulate a wiped container DB and restore
        other_tmp = tempfile.TemporaryDirectory()
        try:
            other = VisitStore(Path(other_tmp.name) / "other.sqlite3")
            result = other.restore_snapshot(snapshot_visits, snapshot_usage)
            self.assertEqual(result["visits_inserted"], 1)
            self.assertEqual(result["usage_inserted"], 1)
            again = other.restore_snapshot(snapshot_visits, snapshot_usage)
            self.assertEqual(again["visits_inserted"], 0)
            self.assertEqual(again["usage_inserted"], 0)
            self.assertEqual(again["visits_skipped"], 1)
            self.assertEqual(again["usage_skipped"], 1)
            restored = other.records(limit=10)[0]
            self.assertEqual(restored["id"], v["id"])
            self.assertEqual(restored["ts_cst"], v["ts_cst"])
            self.assertEqual(restored["ip"], "1.2.3.4")
            self.assertEqual(other.summary()["total_views"], 1)
        finally:
            other_tmp.cleanup()


if __name__ == "__main__":
    unittest.main()
