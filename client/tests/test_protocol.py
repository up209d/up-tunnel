"""Checks this implementation against the shared vectors in tests/protocol-vectors.json.

Those same vectors are asserted by the Node client, so a protocol change that only lands
in one implementation fails here.

    cd client && python -m unittest discover tests
"""

import asyncio
import json
import os
import unittest

from uptunnel import protocol as p
from uptunnel.cli import _specs_from_config
from uptunnel.client import (
    Stream,
    TunnelSpec,
    _has_required_cookie,
    _has_required_header,
    _rewrite_host_header,
    parse_required_cookie,
    parse_required_header,
)

VECTORS_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "tests", "protocol-vectors.json"
)

with open(VECTORS_PATH, "r", encoding="utf-8") as fh:
    VECTORS = json.load(fh)


class TestFrameTypes(unittest.TestCase):
    def test_numbers_match_shared_vectors(self):
        self.assertEqual(
            {
                "HELLO": p.HELLO,
                "HELLO_OK": p.HELLO_OK,
                "ERROR": p.ERROR,
                "OPEN_TUNNEL": p.OPEN_TUNNEL,
                "TUNNEL_OK": p.TUNNEL_OK,
                "CLOSE_TUNNEL": p.CLOSE_TUNNEL,
                "STREAM_OPEN": p.STREAM_OPEN,
                "STREAM_DATA": p.STREAM_DATA,
                "STREAM_EOF": p.STREAM_EOF,
                "STREAM_ACK": p.STREAM_ACK,
                "STREAM_RESET": p.STREAM_RESET,
            },
            VECTORS["frameTypes"],
        )

    def test_protocol_version_matches(self):
        self.assertEqual(p.PROTOCOL_VERSION, VECTORS["version"])


class TestEncode(unittest.TestCase):
    def test_produces_exact_bytes(self):
        for v in VECTORS["encode"]:
            with self.subTest(v["name"]):
                if v["kind"] == "stream_data":
                    frame = p.stream_data(v["streamId"], bytes.fromhex(v["payloadHex"]))
                elif v["kind"] == "stream_only":
                    frame = p.stream_only(v["type"], v["streamId"])
                elif v["kind"] == "stream_ack":
                    frame = p.stream_ack(v["streamId"], v["bytes"])
                else:
                    self.fail("unknown vector kind %s" % v["kind"])
                self.assertEqual(frame.hex(), v["hex"])


class TestDecode(unittest.TestCase):
    def test_reads_vectors_back(self):
        for v in VECTORS["decode"]:
            with self.subTest(v["name"]):
                frame_type, stream_id, body = p.decode(bytes.fromhex(v["hex"]))
                expect = v["expect"]
                self.assertEqual(frame_type, expect["type"])

                if expect["kind"] == "control":
                    self.assertIsNone(stream_id)
                    self.assertEqual(body, expect["body"])
                else:
                    self.assertEqual(stream_id, expect["streamId"])
                    if "payloadHex" in expect:
                        self.assertEqual(body.hex(), expect["payloadHex"])
                    if "json" in expect:
                        self.assertEqual(p.payload_json(body), expect["json"])

    def test_rejects_malformed_frames(self):
        for v in VECTORS["decodeErrors"]:
            with self.subTest(v["name"]):
                with self.assertRaises(p.ProtocolError):
                    p.decode(bytes.fromhex(v["hex"]))

    def test_round_trip_survives_every_byte_value(self):
        payload = bytes(range(256))
        frame_type, stream_id, out = p.decode(p.stream_data(1234, payload))
        self.assertEqual(frame_type, p.STREAM_DATA)
        self.assertEqual(stream_id, 1234)
        self.assertEqual(out, payload)


class TestHostRewrite(unittest.TestCase):
    def test_matches_shared_vectors(self):
        for v in VECTORS["hostRewrite"]:
            with self.subTest(v["name"]):
                out = _rewrite_host_header(v["in"].encode("latin-1"), v["target"])
                self.assertEqual(out.decode("latin-1"), v["out"])

    def test_never_corrupts_non_ascii_body_bytes(self):
        tail = bytes([0x00, 0xFF, 0xC3, 0x28, 0x80])
        head = b"POST / HTTP/1.1\r\nHost: a.example.com\r\n\r\n" + tail
        out = _rewrite_host_header(head, "127.0.0.1:3000")
        self.assertEqual(out[-5:], tail)
        self.assertIn(b"Host: 127.0.0.1:3000\r\n", out)


class TestRequireHeader(unittest.TestCase):
    def test_matches_shared_vectors(self):
        for v in VECTORS["requireHeader"]:
            with self.subTest(v["name"]):
                required = parse_required_header(v["header"])
                self.assertEqual(
                    _has_required_header(v["in"].encode("latin-1"), required), v["allowed"]
                )

    def test_doubtful_rule_is_an_error_never_an_open_tunnel(self):
        for bad in ["", "X-Key", "X-Key:", ": v", "X_Key: v", "X Key: v", "X-Key: a\nb", None, 5]:
            for key in ("require_header", "requireHeader"):
                with self.subTest(bad=bad, key=key), self.assertRaises(SystemExit):
                    _specs_from_config({"tunnels": [{"subdomain": "a", "target": 1, key: bad}]})
        with self.assertRaises(SystemExit):
            _specs_from_config(
                {"tunnels": [{"kind": "tcp", "target": 22, "require_header": "X-Key: v"}]}
            )

    def _run(self, *chunks, header=("x-tunnel-key", "s3cret"), cookie=None):
        """Feeds one stream; returns (bytes the app got or None, bytes the visitor got, acked)."""

        async def go():
            got = []

            async def app(reader, writer):
                got.append(await reader.read(65536))
                writer.write(b"app-reply")
                writer.close()

            server = await asyncio.start_server(app, "127.0.0.1", 0)
            sent = []

            class FakeAgent:
                streams = {}
                send = staticmethod(sent.append)

            spec = TunnelSpec("a", "http", "127.0.0.1", server.sockets[0].getsockname()[1])
            spec.require_header = header
            spec.require_cookie = cookie
            stream = Stream(FakeAgent(), 1, spec, 65536)
            for c in chunks:
                stream.feed(c)
            stream.feed_eof()
            await asyncio.wait_for(stream.run(), 5)
            server.close()
            out, acked = b"", 0
            for frame in sent:
                kind, _, payload = p.decode(frame)
                if kind == p.STREAM_DATA:
                    out += payload
                elif kind == p.STREAM_ACK:
                    acked += int.from_bytes(payload[:4], "big")
            return (got[0] if got else None), out, acked

        return asyncio.run(go())

    def test_cookie_matches_shared_vectors(self):
        for v in VECTORS["requireCookie"]:
            with self.subTest(v["name"]):
                required = parse_required_cookie(v["cookie"])
                self.assertEqual(
                    _has_required_cookie(v["in"].encode("latin-1"), required), v["allowed"]
                )

    def test_doubtful_cookie_is_an_error(self):
        for bad in ["", "k", "k=", "=v", "a b=v", "k=a b", "k=a;b", 'k="v"', None, 5]:
            for key in ("require_cookie", "requireCookie"):
                with self.subTest(bad=bad, key=key), self.assertRaises(SystemExit):
                    _specs_from_config({"tunnels": [{"subdomain": "a", "target": 1, key: bad}]})
        with self.assertRaises(SystemExit):
            _specs_from_config({"tunnels": [{"kind": "tcp", "target": 22, "require_cookie": "k=v"}]})

    def test_names_are_lowercased_and_secrets_left_alone(self):
        self.assertEqual(parse_required_header("X-Tunnel-Key: AbC"), ("x-tunnel-key", "AbC"))
        self.assertEqual(parse_required_cookie("Tunnel_Key=AbC=="), ("tunnel_key", "AbC=="))

    def test_header_or_cookie_is_enough(self):
        cookie = ("tunnel_key", "c00kie")
        for line in (b"X-Tunnel-Key: s3cret", b"Cookie: tunnel_key=c00kie"):
            with self.subTest(line):
                got, _, _ = self._run(b"GET / HTTP/1.1\r\n" + line + b"\r\n\r\n", cookie=cookie)
                self.assertIsNotNone(got)
        with self.assertLogs("uptunnel", "WARNING"):
            got, out, _ = self._run(
                b"GET / HTTP/1.1\r\nCookie: a=1\r\n\r\n", header=None, cookie=cookie
            )
        self.assertIsNone(got)
        self.assertTrue(out.startswith(b"HTTP/1.1 401 "))

    def test_rejected_request_never_reaches_the_app(self):
        chunks = [b"POST / HTTP/1.1\r\nHost: a\r\n\r\n", b"X-Tunnel-Key: s3cret\r\n\r\n"]
        with self.assertLogs("uptunnel", "WARNING"):
            got, out, acked = self._run(*chunks)
        self.assertIsNone(got)
        self.assertTrue(out.startswith(b"HTTP/1.1 401 "))
        self.assertEqual(acked, sum(map(len, chunks)))

    def test_accepted_request_arrives_whole(self):
        req = b"POST / HTTP/1.1\r\nHost: a\r\nX-Tunnel-Key: s3cret\r\n\r\nbody"
        got, out, acked = self._run(req[:40], req[40:])
        self.assertEqual(got, req)
        self.assertEqual(out, b"app-reply")
        self.assertEqual(acked, len(req))


if __name__ == "__main__":
    unittest.main()
