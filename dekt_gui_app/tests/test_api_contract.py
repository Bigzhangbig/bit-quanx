import unittest
from unittest.mock import patch

from dekt_gui_app.dekt_gui import api_client as api


def success(data):
    return True, "OK", {"code": 200, "data": data}


class ApiContractTest(unittest.TestCase):
    def test_status_accepts_only_explicit_boolean_for_requested_course(self):
        with patch.object(api, "_api_request") as request:
            for enrolled in (True, False):
                request.return_value = success({"course_id": "42", "is_apply": enrolled})
                self.assertEqual(api.get_course_enrollment("fixture", 42), (True, "OK", enrolled))
            self.assertEqual(request.call_args.args, ("GET", "/api/course/status?course_id=42"))
            for data in (
                {"course_id": 42, "sign_status": 2},
                {"course_id": 42, "is_apply": "false"},
                {"course_id": 42, "is_apply": 0},
                {"course_id": 99, "is_apply": False},
                {"is_apply": True},
                None,
            ):
                with self.subTest(data=data):
                    request.return_value = success(data)
                    value = api.get_course_enrollment("fixture", 42)
                    self.assertFalse(value[0])
                    self.assertIsNone(value[2])

    def test_status_transport_and_application_failure_do_not_mean_unenrolled(self):
        with patch.object(api, "_api_request") as request:
            for result in (
                (False, "HTTP 503", {}),
                (True, "OK", {"code": 403, "data": {"course_id": "42", "is_apply": False}}),
                (True, "OK", {"code": 200.0, "data": {"course_id": "42", "is_apply": False}}),
                (True, "OK", []),
            ):
                request.return_value = result
                self.assertIsNone(api.get_course_enrollment("fixture", 42)[2])

    def test_cancel_only_sends_course_id_and_checks_business_status(self):
        with patch.object(api, "_api_request") as request:
            request.return_value = success({})
            self.assertTrue(api.cancel_course("fixture", 42)[0])
            self.assertEqual(request.call_args.args, ("POST", "/api/course/cancelApply"))
            self.assertEqual(request.call_args.kwargs["json_body"], {"course_id": 42})
            request.return_value = (True, "OK", {"code": 400, "message": "未成功"})
            self.assertFalse(api.cancel_course("fixture", 42)[0])

    def test_optional_my_activity_filter_does_not_alter_old_default(self):
        with patch.object(api, "_api_request", return_value=success({"items": [{"id": 42}]})) as request:
            self.assertEqual(api.list_my_courses("fixture")[2], [{"id": 42}])
            self.assertIsNone(request.call_args.kwargs["query_params"]["check_status"])
            api.list_my_courses("fixture", check_status=0)
            self.assertEqual(request.call_args.kwargs["query_params"]["check_status"], 0)

    def test_read_only_score_pages_are_whitelisted_and_keep_decimal_strings(self):
        paths = {
            "base": "/api/transcript/baseScore/list",
            "leader": "/api/transcript/leaderScore/list",
            "moral": "/api/transcript/MoralEdu/list",
            "records": "/api/transcript/course/evaluate/records",
        }
        data = {"items": [{"score": "0.25"}], "total": 23, "page": 2}
        with patch.object(api, "_api_request", return_value=success(data)) as request:
            for kind, path in paths.items():
                with self.subTest(kind=kind):
                    self.assertEqual(api.get_transcript_detail_page("fixture", kind, 2)[2], data)
                    self.assertEqual(request.call_args.args, ("GET", path))
                    query = {"page": 2, "limit": 20}
                    if kind == "records":
                        query["type"] = 1
                    self.assertEqual(request.call_args.kwargs["query_params"], query)

    def test_score_rejects_unapproved_paths_bad_pages_and_malformed_responses(self):
        with patch.object(api, "_api_request") as request:
            self.assertFalse(api.get_transcript_detail_page("fixture", "../private")[0])
            self.assertFalse(api.get_transcript_detail_page("fixture", "base", 0)[0])
            self.assertFalse(api.get_transcript_detail_page("fixture", "base", 1, 101)[0])
            request.assert_not_called()
            for data in (
                {"items": [], "page": 2, "total": 0},
                {"items": [], "page": 1, "total": True},
                {"items": [{},"bad"], "page": 1, "total": 2},
            ):
                request.return_value = success(data)
                self.assertFalse(api.get_transcript_detail_page("fixture", "base")[0])
