#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Exercise the download smoke tool with real media and a loopback HTTP fixture."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import threading
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / "tools" / "download-smoke.mjs"
TOKEN = "loopback-account-token"


def media(path, dimensions):
    subprocess.run([
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", f"color=c=blue:s={dimensions}:r=24",
        "-f", "lavfi", "-i", "sine=frequency=1000", "-t", "1",
        "-c:v", "libx264", "-threads:v", "1", "-c:a", "aac", str(path),
    ], check=True)
    return path.read_bytes()


def run(directory):
    original = media(directory / "original.mkv", "640x360")
    encoded = media(directory / "encoded.mp4", "320x180")
    edition = {"Id": "edition", "Protocol": "File", "VideoType": "VideoFile", "Container": "mkv",
               "RunTimeTicks": 10000000, "Size": len(original),
               "MediaStreams": [{"Type": "Video", "Width": 640, "Height": 360}]}
    film = {"Id": "film", "Type": "Movie", "MediaType": "Video", "MediaSources": [edition]}
    policy = {"Policy": {"EnableContentDownloading": True, "EnableAudioPlaybackTranscoding": True,
                         "EnableVideoPlaybackTranscoding": True}}
    requests = []
    bad_transfer = False

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def reply(self, value, status=200):
            payload = value if isinstance(value, bytes) else json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def handle_request(self):
            url = urlsplit(self.path)
            path, query = url.path, parse_qs(url.query)
            if TOKEN in self.path or f'Token="{TOKEN}"' not in self.headers.get("Authorization", ""):
                return self.reply({}, 401)
            requests.append((self.command, path))
            if self.command == "GET" and path == "/jf/System/Info/Public":
                return self.reply({"Version": "10.8.13"})
            if self.command == "GET" and path == "/jf/Items":
                return self.reply({"Items": [film], "TotalRecordCount": 1})
            if self.command == "GET" and path == "/jf/Users/u/Items/film":
                return self.reply(film)
            if self.command == "GET" and path == "/jf/Users/u":
                return self.reply(policy)
            if self.command == "GET" and path == "/jf/Videos/edition/AdditionalParts":
                return self.reply({"Items": []})
            if self.command == "GET" and path == "/jf/Videos/film/stream":
                if query == {"static": ["true"], "MediaSourceId": ["edition"]}:
                    return self.reply(original)
            if self.command == "GET" and path == "/jf/Videos/film/stream.mp4":
                if (query.get("allowvideostreamcopy") == ["false"] and query.get("allowaudiostreamcopy") == ["false"]
                        and query.get("playsessionid") == ["download-session"]):
                    return self.reply(b"", 500) if bad_transfer else self.reply(encoded)
            if self.command == "POST" and path == "/jf/Items/film/PlaybackInfo":
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if request.get("MediaSourceId") == "edition" and request.get("MaxStreamingBitrate") == 1000000:
                    return self.reply({"PlaySessionId": "download-session", "MediaSources": [
                        {"Id": "edition", "SupportsTranscoding": True, "TranscodingUrl": "/Videos/film/stream.mp4?"
                         "MediaSourceId=edition&PlaySessionId=download-session&VideoCodec=h264&AudioCodec=aac&ApiKey=" + TOKEN}]})
            if self.command == "DELETE" and path == "/jf/Videos/ActiveEncodings":
                if query == {"DeviceId": ["smoke-device"], "PlaySessionId": ["download-session"]}:
                    return self.reply(b"", 204)
            return self.reply({}, 404)

        do_GET = do_POST = do_DELETE = handle_request

    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        try:
            config = directory / "account.json"
            config.write_text(json.dumps({"server": f"http://127.0.0.1:{server.server_port}/jf",
                                          "userId": "u", "token": TOKEN}))
            scratch = directory / "scratch"
            scratch.mkdir()

            def smoke():
                result = subprocess.run(["node", str(TOOL), str(config)], text=True, capture_output=True,
                                        timeout=20, env={**os.environ, "TMPDIR": str(scratch)})
                assert TOKEN not in result.stdout + result.stderr
                assert not list(scratch.iterdir()), "temporary media must be cleaned up"
                return result

            result = smoke()
            assert result.returncode == 0, result.stderr
            transfers = [json.loads(line) for line in result.stdout.splitlines()[:2]]
            assert [(row["mode"], row["videoHeight"]) for row in transfers] == [("original", 360), ("transcoded", 180)]
            assert requests[-1] == ("DELETE", "/jf/Videos/ActiveEncodings")

            bad_transfer = True
            result = smoke()
            assert result.returncode != 0 and "HTTP 500" in result.stderr
            assert requests[-2:] == [("GET", "/jf/Videos/film/stream.mp4"), ("DELETE", "/jf/Videos/ActiveEncodings")]

            config.write_text(f'{{"token": "{TOKEN}" broken}}')
            result = smoke()
            assert result.returncode != 0 and "Could not read smoke account configuration" in result.stderr
        finally:
            server.shutdown()
            worker.join()


if __name__ == "__main__":
    with TemporaryDirectory() as temporary_directory:
        run(Path(temporary_directory))
    print("Download smoke tool passed 3 loopback cases")
