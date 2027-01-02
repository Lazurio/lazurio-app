"""A green trial means that every case was measured: python3 -m unittest, in this folder."""
import json
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import drive


def lane(name, received):
    return {"name": name, "received": received, "acks": [], "unanswered": [],
            "conns": [{"tried": 0, "opened": 1}]}


class Measured(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        phone = types.SimpleNamespace(name="android", version="test", start=lambda *_: None,
                                      log=lambda: "", standstill=lambda: 0)
        self.trial = drive.Trial(phone, Path(folder.name), "t")
        self.runs = Path(folder.name) / "tailnet" / "runs"
        self.runs.mkdir(parents=True)
        for name, value in (("mark", lambda *_: 0), ("say", lambda *_: None),
                            ("api", lambda *_: {"run": {"lanes": {}}})):
            patch = mock.patch.object(drive, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def report(self, *lanes):
        (self.runs / f"{self.trial.run}.p.page.json").write_text(json.dumps(
            {"page": "p", "at": 9000, "clock": {"offset": 0}, "agent": "", "boots": 1, "events": [],
             "lanes": list(lanes)}))

    def test_a_connection_case_without_a_report_is_an_error(self):
        self.trial.begin("case", 1)
        self.trial.save()
        self.assertIn("measure_error", self.trial.results[0])
        self.assertFalse(drive.measured(self.trial.results))

    def test_a_report_without_one_of_the_connections_is_an_error(self):
        self.trial.begin("case", 1)
        self.report(lane("plain", [1, 1000]))
        self.trial.save()
        self.assertFalse(drive.measured(self.trial.results))

    def test_one_missing_report_among_measured_cases_is_an_error(self):
        self.trial.begin("case", 1)
        self.report(lane("plain", [1, 1000]), lane("chat", [1, 1000]))
        self.trial.save()
        self.trial.begin("case", 2)
        self.trial.save()
        self.assertFalse(drive.measured(self.trial.results))

    def test_a_connection_that_did_not_come_back_is_measured(self):
        self.trial.begin("case", 1)
        self.report(lane("plain", [1, 1000]), lane("chat", [1, 1000]))
        self.trial.save([("visible", 5000)])
        self.assertIsNone(self.trial.results[0]["lanes"]["chat"]["after"]["visible"]["first_message_ms"])
        self.assertTrue(drive.measured(self.trial.results))

    def test_the_files_need_no_report_of_a_connection(self):
        self.trial.begin("file-upload", 1, path="/files")
        self.trial.save(finished=True)
        self.assertTrue(drive.measured(self.trial.results))

    def test_no_result_at_all_is_an_error(self):
        self.assertFalse(drive.measured([]))


if __name__ == "__main__":
    unittest.main()
