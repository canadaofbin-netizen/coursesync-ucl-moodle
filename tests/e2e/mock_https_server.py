"""
Self-contained local HTTPS mock server for REAL Google Chrome 155 MV3 Extension E2E testing.
Simulates UCL Moodle 4.x, Blackboard Ally, AWS S3 (eu-west-2 & eu-central-1), and Google Drive API v3
on TLS port 443 inside an isolated ephemeral Docker container, with a JSON control API on port 18080
and a lightweight TCP forwarder 0.0.0.0:19222 -> 127.0.0.1:19223 for host CDP access.
"""
from __future__ import annotations
import base64
import hashlib
import http.server
import json
import os
import socket
import ssl
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlparse

STATE_LOCK = threading.Lock()
STATE = {
    "scenario": "normal",  # normal | etag_v2 | login_302 | login_200_html_svg | cloudflare_403 | transient_503 | slow_cancel | drive_resumable | drive_quota | stress_50
    "requests": [],
    "ally_polls": {},
    "drive_sessions": {},
    "drive_uploads": {},  # fileId -> {name, bytes_len, sha256, chunk_puts}
    "drive_folders": {"root-drive-folder": {"id": "root-drive-folder", "name": "UCL_Moodle_Sync", "trashed": False}},
    "drive_id_seq": 100,
    "resource_get_counts": {},
}


def make_jwt() -> str:
    hdr = base64.urlsafe_b64encode(json.dumps({"alg": "HS256"}).encode()).decode().rstrip("=")
    pay = base64.urlsafe_b64encode(json.dumps({"exp": 4700000000}).encode()).decode().rstrip("=")
    return f"{hdr}.{pay}.mocksignature"


FAKE_JWT = make_jwt()

# Pre-build deterministic real-header binary payloads once in RAM
PDF_SMALL = b"%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n"
PPTX_SMALL = b"PK\x03\x04" + b"CourseSync Small PPTX Payload " * 40
# 12 MiB real ZIP/PPTX payload (> 10 MiB OPFS threshold!)
PPTX_12MIB = b"PK\x03\x04" + (b"\x01\x02\x03\x04CourseSync12MiB" * (12 * 1024 * 1024 // 18))[: 12 * 1024 * 1024 - 4]
PPTX_12MIB_SHA256 = hashlib.sha256(PPTX_12MIB).hexdigest()
# 10 MiB real PDF payload for Google Drive 8 MiB multi-chunk Resumable Upload!
PDF_10MIB = b"%PDF-1.7\n" + (b"0123456789ABCDEF" * (10 * 1024 * 1024 // 16))[: 10 * 1024 * 1024 - 9]
PDF_10MIB_SHA256 = hashlib.sha256(PDF_10MIB).hexdigest()
HW_TEMPLATE_V1 = b"# Week 1 Homework Blank Template v1\n"
HW_TEMPLATE_V2 = b"# Week 1 Homework Blank Template v2 (updated by lecturer)\n"
CSV_BOOK_DATA = b"id,score\n1,95\n2,88\n"
HTML_VALID = b"<!DOCTYPE html><html><head><title>Lab Report</title></head><body><h1>Stats Output</h1></body></html>"
SVG_VALID = b'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>'
LOGIN_HTML_LARGE_HEAD = (
    f"<!DOCTYPE html><html><head><title>UCL Moodle Login</title><!-- {'x' * 5000} --></head>"
    f'<body id="page-login-index"><form action="https://moodle.ucl.ac.uk/login/index.php">'
    f'<a href="/auth/oidc/">UCL Single Sign-On</a></form></body></html>'
).encode("utf-8")


def reset_state(scenario: str = "normal") -> None:
    with STATE_LOCK:
        STATE["scenario"] = scenario
        STATE["requests"] = []
        STATE["ally_polls"] = {}
        STATE["drive_sessions"] = {}
        STATE["drive_uploads"] = {}
        STATE["drive_folders"] = {
            "root-drive-folder": {"id": "root-drive-folder", "name": "UCL_Moodle_Sync", "trashed": False}
        }
        STATE["drive_id_seq"] = 100
        STATE["resource_get_counts"] = {}


def record_req(host: str, method: str, path: str) -> None:
    with STATE_LOCK:
        STATE["requests"].append({"host": host, "method": method, "path": path})


class MockHttpsHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass  # Keep container stdout clean

    def _send_bytes(self, status: int, body: bytes, headers: dict | None = None):
        hdrs = headers or {}
        self.send_response(status)
        if "Content-Length" not in hdrs:
            self.send_header("Content-Length", str(len(body)))
        for k, v in hdrs.items():
            self.send_header(k, v)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _send_json(self, status: int, obj, headers: dict | None = None):
        raw = json.dumps(obj).encode("utf-8")
        h = {"Content-Type": "application/json; charset=utf-8"}
        if headers:
            h.update(headers)
        self._send_bytes(status, raw, h)

    def _read_body(self) -> bytes:
        cl = int(self.headers.get("Content-Length") or "0")
        return self.rfile.read(cl) if cl > 0 else b""

    def do_GET(self):
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        record_req(host, "GET", self.path)
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        with STATE_LOCK:
            scenario = STATE["scenario"]

        if host == "www.googleapis.com":
            return self._handle_drive_get(parsed, qs, scenario)
        if host == "prod-eu-central-1.ally.ac":
            return self._handle_ally_get(parsed)
        if host == "ally-eu.s3.eu-central-1.amazonaws.com":
            tag = os.path.basename(parsed.path) or "tagged.pdf"
            return self._send_bytes(
                200,
                PDF_SMALL + f"% Ally Tagged PDF {tag}\n".encode("utf-8"),
                {"Content-Type": "application/pdf", "Content-Disposition": f'attachment; filename="{tag}"'},
            )
        if host == "ucl-moodle.s3.eu-west-2.amazonaws.com":
            return self._handle_s3_moodle_get(parsed, qs, scenario)
        if host == "moodle.ucl.ac.uk":
            return self._handle_moodle_get(parsed, qs, scenario)

        return self._send_bytes(404, b"Unknown mock host")

    def do_POST(self):
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        record_req(host, "POST", self.path)
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        body = self._read_body()
        with STATE_LOCK:
            scenario = STATE["scenario"]

        if host == "www.googleapis.com":
            return self._handle_drive_post_or_patch("POST", parsed, qs, body, scenario)
        if host == "moodle.ucl.ac.uk" and parsed.path == "/lib/ajax/service.php":
            return self._handle_moodle_ajax(body, scenario)
        return self._send_bytes(404, b"Not found")

    def do_PATCH(self):
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        record_req(host, "PATCH", self.path)
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        body = self._read_body()
        with STATE_LOCK:
            scenario = STATE["scenario"]
        if host == "www.googleapis.com":
            return self._handle_drive_post_or_patch("PATCH", parsed, qs, body, scenario)
        return self._send_bytes(404, b"Not found")

    def do_PUT(self):
        host = (self.headers.get("Host") or "").split(":")[0].lower()
        record_req(host, "PUT", self.path)
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        body = self._read_body()
        with STATE_LOCK:
            scenario = STATE["scenario"]
        if host == "www.googleapis.com":
            return self._handle_drive_resumable_put(parsed, qs, body, scenario)
        return self._send_bytes(404, b"Not found")

    # --- Moodle Handlers ---

    def _handle_moodle_get(self, parsed, qs, scenario: str):
        if parsed.path == "/my/courses.php":
            if scenario == "login_302":
                return self._send_bytes(
                    302,
                    b"",
                    {"Location": "https://login.microsoftonline.com/common/oauth2/authorize"},
                )
            if scenario == "cloudflare_403":
                return self._send_bytes(
                    403,
                    b"<html><head><title>Just a moment...</title></head><body><div class='cf-turnstile'>Verify you are human</div></body></html>",
                    {"Content-Type": "text/html; charset=utf-8"},
                )
            return self._send_bytes(
                200,
                b'<!DOCTYPE html><html><body id="page-my-index"><script>M.cfg={"sesskey":"SK_E2E_01","userid":42};</script></body></html>',
                {"Content-Type": "text/html; charset=utf-8"},
            )

        if parsed.path == "/course/view.php":
            cid = qs.get("id", ["101"])[0]
            if scenario in ("stress_50", "drive_resumable", "drive_quota", "login_200_html_svg", "slow_cancel"):
                return self._send_bytes(
                    200,
                    b'<body id="page-course-view"><div class="course-content"></div></body>',
                    {"Content-Type": "text/html; charset=utf-8"},
                )
            # Course 101 includes availabilityinfo (tests zero false LOCKED_ACTIVITY!) + Ally JWT & module maps
            html = (
                f'<!DOCTYPE html><html><body id="page-course-view-topics"><div class="course-content">'
                f'<div class="availabilityinfo">Not available unless: Group Z</div>'
                f'<script>require(["filter_ally/main"],function(amd){{amd.init("{FAKE_JWT}","https://prod-eu-central-1.ally.ac",206);}});'
                f'var ally_module_maps={{"file_resources":{{"1001":{{"content":"hash_deckA"}},"1002":{{"content":"hash_deckB"}},"1005":{{"content":"hash_big12"}}}}}};</script>'
                f'<li class="section" data-sectionid="998877" data-number="1" data-sectionname="Week 1: Foundations">'
                f'<a href="/mod/resource/view.php?id=1001">Deck A Slides</a>'
                f'<a href="/mod/coursework/view.php?id=2002">Coursework 1 Brief</a>'
                f'<a href="/mod/book/view.php?id=3001">Reading Guide Book</a>'
                f'</li></div></body></html>'
            ).encode("utf-8")
            return self._send_bytes(200, html, {"Content-Type": "text/html; charset=utf-8"})

        if parsed.path == "/mod/folder/view.php":
            html = (
                b'<div id="region-main">'
                b'<a href="https://moodle.ucl.ac.uk/pluginfile.php/50/mod_folder/content/0/Lab1/SubA/notes.pdf">notes.pdf</a>'
                b'</div>'
            )
            return self._send_bytes(200, html, {"Content-Type": "text/html; charset=utf-8"})

        if parsed.path == "/mod/coursework/view.php":
            html = (
                b'<div id="region-main">'
                b'<a href="https://moodle.ucl.ac.uk/pluginfile.php/50/mod_coursework/intro/cw1_brief.pdf">cw1_brief.pdf</a>'
                b'</div>'
            )
            return self._send_bytes(200, html, {"Content-Type": "text/html; charset=utf-8"})

        if parsed.path == "/mod/book/view.php":
            ch = qs.get("chapterid", ["1"])[0]
            if ch == "2":
                html = (
                    b'<div id="region-main">'
                    b'<a href="https://moodle.ucl.ac.uk/pluginfile.php/50/mod_book/chapter/2/experiment_data.csv">experiment_data.csv</a>'
                    b'</div>'
                )
            else:
                html = (
                    b'<div id="region-main"><nav>'
                    b'<a href="/mod/book/view.php?id=3001&chapterid=1">Ch 1</a>'
                    b'<a href="/mod/book/view.php?id=3001&chapterid=2">Ch 2</a>'
                    b'</nav></div>'
                )
            return self._send_bytes(200, html, {"Content-Type": "text/html; charset=utf-8"})

        if parsed.path == "/mod/resource/view.php":
            rid = qs.get("id", [""])[0]
            with STATE_LOCK:
                STATE["resource_get_counts"][rid] = STATE["resource_get_counts"].get(rid, 0) + 1

            if scenario == "login_200_html_svg" and rid in ("1008", "1009"):
                fname = "Report.html" if rid == "1008" else "Diagram.svg"
                return self._send_bytes(
                    200,
                    LOGIN_HTML_LARGE_HEAD,
                    {"Content-Type": "text/html; charset=utf-8", "Content-Disposition": f'attachment; filename="{fname}"'},
                )
            if scenario == "transient_503" and rid == "1001":
                return self._send_bytes(503, b"<html>503 Temporarily Unavailable</html>", {"Content-Type": "text/html"})
            if scenario == "slow_cancel":
                # Stream slowly so mid-sync cancel can abort cleanly
                self.send_response(200)
                self.send_header("Content-Type", "application/pdf")
                self.send_header("Content-Disposition", 'attachment; filename="SlowLecture.pdf"')
                self.send_header("Content-Length", str(len(PDF_SMALL) + 200000))
                self.end_headers()
                try:
                    self.wfile.write(PDF_SMALL)
                    self.wfile.flush()
                    for _ in range(40):
                        time.sleep(0.25)
                        self.wfile.write(b"%" * 5000)
                        self.wfile.flush()
                except Exception:
                    pass
                return
            if rid == "1006":
                # External YouTube redirect (unpermitted host -> must be safely skipped!)
                return self._send_bytes(302, b"", {"Location": "https://youtube.com/watch?v=dQw4w9WgXcQ"})
            # Standard Moodle S3 presigned redirect
            return self._send_bytes(
                302,
                b"",
                {"Location": f"https://ucl-moodle.s3.eu-west-2.amazonaws.com/objects/rid_{rid}?X-Amz-Signature=ok"},
            )

        if parsed.path.startswith("/pluginfile.php/"):
            if parsed.path.endswith("notes.pdf"):
                return self._send_bytes(200, PDF_SMALL, {"Content-Type": "application/pdf"})
            if parsed.path.endswith("cw1_brief.pdf"):
                return self._send_bytes(200, PDF_SMALL, {"Content-Type": "application/pdf"})
            if parsed.path.endswith("experiment_data.csv"):
                return self._send_bytes(200, CSV_BOOK_DATA, {"Content-Type": "text/csv"})

        return self._send_bytes(404, b"Not found")

    def _handle_s3_moodle_get(self, parsed, qs, scenario: str):
        rid = parsed.path.split("rid_")[-1]
        ver = "v2" if scenario == "etag_v2" else "v1"

        if rid.startswith("stress_"):
            idx = rid.split("_")[1]
            payload = PDF_SMALL + f"% Stress file {idx}\n".encode()
            return self._send_bytes(
                200,
                payload,
                {
                    "Content-Type": "application/pdf",
                    "Content-Disposition": f'attachment; filename="Stress_File_{idx}.pdf"',
                    "ETag": f'"stress-{idx}"',
                },
            )
        if rid == "1001":
            return self._send_bytes(
                200,
                PPTX_SMALL,
                {
                    "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                    "Content-Disposition": 'attachment; filename="DeckA.pptx"',
                    "ETag": f'"e1001-{ver}"',
                },
            )
        if rid == "1002":
            return self._send_bytes(
                200,
                PPTX_SMALL,
                {
                    "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                    "Content-Disposition": 'attachment; filename="DeckB.pptx"',
                    "ETag": f'"e1002-{ver}"',
                },
            )
        if rid == "1003":
            return self._send_bytes(
                200,
                PDF_SMALL,
                {
                    "Content-Type": "application/pdf",
                    "Content-Disposition": 'attachment; filename="DeckB.pdf"',
                    "ETag": f'"e1003-{ver}"',
                },
            )
        if rid == "1004":
            data = HW_TEMPLATE_V2 if scenario == "etag_v2" else HW_TEMPLATE_V1
            return self._send_bytes(
                200,
                data,
                {
                    "Content-Type": "text/plain; charset=utf-8",
                    "Content-Disposition": 'attachment; filename="Week1_homework_blank.Rmd"',
                    "ETag": f'"e1004-{ver}"',
                },
            )
        if rid == "1005":
            # 12 MiB PPTX deck -> tests REAL Chrome OPFS spooling (>10 MiB)!
            return self._send_bytes(
                200,
                PPTX_12MIB,
                {
                    "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                    "Content-Disposition": 'attachment; filename="Large_12MiB_Deck.pptx"',
                    "ETag": f'"e1005-{ver}"',
                },
            )
        if rid == "1007":
            # 150 MiB video guardrail test (never downloaded; Content-Length header triggers skip!)
            return self._send_bytes(
                200,
                b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 1024,
                {
                    "Content-Type": "video/mp4",
                    "Content-Disposition": 'attachment; filename="Lecture_Recording_Huge.mp4"',
                    "Content-Length": str(150 * 1024 * 1024),
                },
            )
        if rid == "1008":
            return self._send_bytes(
                200,
                HTML_VALID,
                {"Content-Type": "text/html; charset=utf-8", "Content-Disposition": 'attachment; filename="Report.html"'},
            )
        if rid == "1009":
            return self._send_bytes(
                200,
                SVG_VALID,
                {"Content-Type": "image/svg+xml", "Content-Disposition": 'attachment; filename="Diagram.svg"'},
            )
        if rid == "1010":
            # 10 MiB PDF for Google Drive multi-chunk 8 MiB Resumable Upload E2E!
            return self._send_bytes(
                200,
                PDF_10MIB,
                {
                    "Content-Type": "application/pdf",
                    "Content-Disposition": 'attachment; filename="Drive_10MiB_Slides.pdf"',
                    "ETag": '"e1010-v1"',
                },
            )
        return self._send_bytes(404, b"S3 object missing")

    def _handle_moodle_ajax(self, body: bytes, scenario: str):
        req_arr = json.loads(body.decode("utf-8"))
        method = req_arr[0]["methodname"]
        args = req_arr[0].get("args", {})

        if method == "core_course_get_enrolled_courses_by_timeline_classification":
            classification = args.get("classification", "inprogress")
            offset = int(args.get("offset", 0))
            if offset > 0:
                return self._send_json(200, [{"error": False, "data": {"courses": [], "nextoffset": offset}}])
            courses = [
                {
                    "id": 101,
                    "fullname": "BASC0047: Machine Reasoning 26/27",
                    "shortname": "BASC0047_26-27",
                    "hidden": False,
                }
            ]
            if classification == "allincludinghidden":
                courses.append(
                    {
                        "id": 202,
                        "fullname": "STAT0001: Old Archived Course 23/24",
                        "shortname": "STAT0001_23-24",
                        "hidden": False,
                    }
                )
            return self._send_json(200, [{"error": False, "data": {"courses": courses, "nextoffset": len(courses)}}])

        if method == "core_courseformat_get_state":
            if scenario == "stress_50":
                cmlist = list(range(1, 51))
                cm = [
                    {
                        "id": i,
                        "name": f"Stress File {i}",
                        "module": "resource",
                        "url": f"https://moodle.ucl.ac.uk/mod/resource/view.php?id=stress_{i}",
                        "visible": True,
                    }
                    for i in cmlist
                ]
                state = {"section": [{"id": 1, "number": 1, "title": "Week 1: Burst", "cmlist": cmlist}], "cm": cm}
                return self._send_json(200, [{"error": False, "data": json.dumps(state)}])

            if scenario in ("drive_resumable", "drive_quota"):
                state = {
                    "section": [{"id": 1, "number": 1, "title": "Week 1: Drive", "cmlist": [1010, 1003]}],
                    "cm": [
                        {"id": 1010, "name": "Drive 10MiB Slides", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1010", "visible": True},
                        {"id": 1003, "name": "Small PDF", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1003", "visible": True},
                    ],
                }
                return self._send_json(200, [{"error": False, "data": json.dumps(state)}])

            if scenario == "login_200_html_svg":
                state = {
                    "section": [{"id": 1, "number": 1, "title": "Week 1", "cmlist": [1008, 1009]}],
                    "cm": [
                        {"id": 1008, "name": "Report.html", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1008", "visible": True},
                        {"id": 1009, "name": "Diagram.svg", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1009", "visible": True},
                    ],
                }
                return self._send_json(200, [{"error": False, "data": json.dumps(state)}])

            if scenario == "slow_cancel":
                state = {
                    "section": [{"id": 1, "number": 1, "title": "Week 1", "cmlist": [1099]}],
                    "cm": [
                        {"id": 1099, "name": "Slow Lecture", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1099", "visible": True},
                    ],
                }
                return self._send_json(200, [{"error": False, "data": json.dumps(state)}])

            # Standard full UCL Moodle feature mix
            state = {
                "section": [
                    {
                        "id": 1,
                        "number": 1,
                        "title": "Week 1: Foundations",
                        "cmlist": [1001, 1002, 1003, 1004, 1005, 1006, 1007, 2001, 2002, 3001],
                    }
                ],
                "cm": [
                    {"id": 1001, "name": "Deck A Slides", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1001", "visible": True, "hascmrestrictions": True},
                    {"id": 1002, "name": "Deck B Slides", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1002", "visible": True},
                    {"id": 1003, "name": "Deck B Native PDF", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1003", "visible": True},
                    {"id": 1004, "name": "Week 1 Homework Blank Template", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1004", "visible": True},
                    {"id": 1005, "name": "Large 12MiB Deck", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1005", "visible": True},
                    {"id": 1006, "name": "External Video Link", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1006", "visible": True},
                    {"id": 1007, "name": "Huge 150MiB Recording", "module": "resource", "url": "https://moodle.ucl.ac.uk/mod/resource/view.php?id=1007", "visible": True},
                    {"id": 2001, "name": "Nested Lab Folder", "module": "folder", "url": "https://moodle.ucl.ac.uk/mod/folder/view.php?id=2001", "visible": True},
                    {"id": 2002, "name": "Coursework 1 Brief", "module": "coursework", "url": "https://moodle.ucl.ac.uk/mod/coursework/view.php?id=2002", "visible": True},
                    {"id": 3001, "name": "Reading Guide Book", "module": "book", "url": "https://moodle.ucl.ac.uk/mod/book/view.php?id=3001", "visible": True},
                ],
            }
            return self._send_json(200, [{"error": False, "data": json.dumps(state)}])

        return self._send_json(200, [{"error": True, "exception": {"errorcode": "unknown", "message": method}}])

    # --- Ally Handlers ---

    def _handle_ally_get(self, parsed):
        key = parsed.path
        with STATE_LOCK:
            n = STATE["ally_polls"].get(key, 0) + 1
            STATE["ally_polls"][key] = n
        if n == 1:
            return self._send_json(202, {"status": "InProgress"})
        parts = [p for p in parsed.path.split("/") if p]
        content_hash = parts[-2] if len(parts) >= 2 and parts[-1].lower() == "pdf" else "tagged"
        return self._send_json(200, {"url": f"https://ally-eu.s3.eu-central-1.amazonaws.com/tagged/{content_hash}.pdf"})

    # --- Google Drive API v3 Handlers ---

    def _handle_drive_get(self, parsed, qs, scenario: str):
        if parsed.path == "/drive/v3/about":
            return self._send_json(200, {"user": {"displayName": "E2E Student", "emailAddress": "e2e@ucl.ac.uk"}})
        if parsed.path.startswith("/drive/v3/files/"):
            fid = parsed.path.split("/drive/v3/files/")[1]
            with STATE_LOCK:
                f = STATE["drive_folders"].get(fid)
            if f:
                return self._send_json(200, {**f, "capabilities": {"canAddChildren": True}})
            return self._send_json(200, {"id": fid, "trashed": False, "capabilities": {"canAddChildren": True}})
        if parsed.path == "/drive/v3/files":
            return self._send_json(200, {"files": []})
        return self._send_json(404, {"error": {"message": "not found"}})

    def _handle_drive_post_or_patch(self, method: str, parsed, qs, body: bytes, scenario: str):
        if scenario == "drive_quota":
            return self._send_json(
                403,
                {"error": {"errors": [{"reason": "storageQuotaExceeded"}], "message": "Drive storage full"}},
            )
        upload_type = qs.get("uploadType", [""])[0]
        if parsed.path == "/drive/v3/files":
            meta = json.loads(body.decode("utf-8"))
            with STATE_LOCK:
                STATE["drive_id_seq"] += 1
                fid = f"drv_folder_{STATE['drive_id_seq']}"
                STATE["drive_folders"][fid] = {"id": fid, "name": meta.get("name", "Folder"), "trashed": False}
            return self._send_json(200, {"id": fid, "name": meta.get("name", "Folder")})

        if upload_type == "resumable":
            meta = json.loads(body.decode("utf-8"))
            with STATE_LOCK:
                STATE["drive_id_seq"] += 1
                sid = f"resumable_{STATE['drive_id_seq']}"
                STATE["drive_sessions"][sid] = {
                    "name": meta.get("name", "file"),
                    "buf": bytearray(),
                    "put_count": 0,
                    "sent_empty_308": False,
                }
            return self._send_bytes(
                200,
                b"",
                {"Location": f"https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id={sid}"},
            )

        if upload_type == "multipart":
            with STATE_LOCK:
                STATE["drive_id_seq"] += 1
                fid = f"drv_small_{STATE['drive_id_seq']}"
                STATE["drive_uploads"][fid] = {"name": "small", "bytes_len": len(body), "sha256": "", "chunk_puts": 1}
            return self._send_json(200, {"id": fid})

        return self._send_json(200, {"id": "drv_patched"})

    def _handle_drive_resumable_put(self, parsed, qs, body: bytes, scenario: str):
        if scenario == "drive_quota":
            return self._send_json(
                403,
                {"error": {"errors": [{"reason": "storageQuotaExceeded"}], "message": "Drive storage full"}},
            )
        sid = qs.get("upload_id", [""])[0]
        cr = self.headers.get("Content-Range", "")
        with STATE_LOCK:
            sess = STATE["drive_sessions"].get(sid)
            if not sess:
                return self._send_json(404, {"error": {"message": "Session expired"}})
            sess["put_count"] += 1

            # Simulate tricky Google Drive HTTP 308 WITHOUT Range header on very first PUT -> extension MUST retry byte 0!
            if not sess["sent_empty_308"] and cr.startswith("bytes 0-"):
                sess["sent_empty_308"] = True
                return self._send_bytes(308, b"", {})

            # Parse `bytes start-end/total`
            rng = cr.replace("bytes ", "")
            span, total_str = rng.split("/")
            if span == "*":
                if len(sess["buf"]) == 0:
                    return self._send_bytes(308, b"", {})
                return self._send_bytes(308, b"", {"Range": f"bytes=0-{len(sess['buf']) - 1}"})
            start_b, end_b = [int(x) for x in span.split("-")]
            assert start_b == len(sess["buf"]), f"Offset mismatch! expected {len(sess['buf'])}, got {start_b}"
            sess["buf"].extend(body)

            if total_str != "*" and len(sess["buf"]) >= int(total_str):
                STATE["drive_id_seq"] += 1
                fid = f"drv_resumable_{STATE['drive_id_seq']}"
                sha = hashlib.sha256(bytes(sess["buf"])).hexdigest()
                STATE["drive_uploads"][fid] = {
                    "name": sess["name"],
                    "bytes_len": len(sess["buf"]),
                    "sha256": sha,
                    "chunk_puts": sess["put_count"],
                }
                return self._send_json(200, {"id": fid})

            return self._send_bytes(308, b"", {"Range": f"bytes=0-{len(sess['buf']) - 1}"})


class ControlHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _json(self, code: int, obj):
        raw = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/state":
            with STATE_LOCK:
                return self._json(
                    200,
                    {
                        "scenario": STATE["scenario"],
                        "request_count": len(STATE["requests"]),
                        "resource_get_counts": STATE["resource_get_counts"],
                        "ally_polls": STATE["ally_polls"],
                        "drive_uploads": STATE["drive_uploads"],
                        "expected_12mib_sha256": PPTX_12MIB_SHA256,
                        "expected_10mib_sha256": PDF_10MIB_SHA256,
                    },
                )
        return self._json(404, {"error": "unknown"})

    def do_POST(self):
        cl = int(self.headers.get("Content-Length") or "0")
        data = json.loads(self.rfile.read(cl).decode("utf-8")) if cl else {}
        if self.path == "/reset":
            reset_state(data.get("scenario", "normal"))
            return self._json(200, {"ok": True, "scenario": STATE["scenario"]})
        return self._json(404, {"error": "unknown"})


def start_tcp_forwarder(listen_port: int, target_port: int):
    def pipe(src: socket.socket, dst: socket.socket):
        try:
            while True:
                chunk = src.recv(65536)
                if not chunk:
                    break
                dst.sendall(chunk)
        except Exception:
            pass
        finally:
            try:
                src.close()
            except Exception:
                pass
            try:
                dst.close()
            except Exception:
                pass

    def serve():
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("0.0.0.0", listen_port))
        srv.listen(64)
        while True:
            client, _ = srv.accept()
            try:
                upstream = socket.create_connection(("127.0.0.1", target_port), timeout=5)
                upstream.settimeout(None)
                client.settimeout(None)
                threading.Thread(target=pipe, args=(client, upstream), daemon=True).start()
                threading.Thread(target=pipe, args=(upstream, client), daemon=True).start()
            except Exception:
                client.close()

    threading.Thread(target=serve, daemon=True).start()


def main():
    cert_path = "/tmp/mock-cert.pem"
    key_path = "/tmp/mock-key.pem"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-keyout",
            key_path,
            "-out",
            cert_path,
            "-days",
            "2",
            "-nodes",
            "-subj",
            "/CN=moodle.ucl.ac.uk",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    # Start CDP TCP forwarder 0.0.0.0:19222 -> 127.0.0.1:19223
    start_tcp_forwarder(19222, 19223)

    # Start HTTP control API on 0.0.0.0:18080
    ctrl = http.server.ThreadingHTTPServer(("0.0.0.0", 18080), ControlHandler)
    threading.Thread(target=ctrl.serve_forever, daemon=True).start()

    # Start HTTPS mock UCL Moodle + Ally + S3 + Google Drive server on 127.0.0.1:443
    https = http.server.ThreadingHTTPServer(("127.0.0.1", 443), MockHttpsHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
    https.socket = ctx.wrap_socket(https.socket, server_side=True)
    print("[mock-https] Ready on :443 (TLS), :18080 (control), :19222->:19223 (CDP)", flush=True)
    https.serve_forever()


if __name__ == "__main__":
    main()
