"""Tests for live-reload stability checks."""

import http.server
import os
import socket
import socketserver
import threading
import time
from urllib.parse import urljoin
from urllib.request import urlopen

import pytest

from colloquium.serve import (
    _watch_and_rebuild,
    _LIVE_RELOAD_SCRIPT,
    _VERSION_PATH,
    _inject_live_reload,
    _make_request_handler,
    _build_snapshot_html,
    _create_http_server,
    _has_unclosed_fenced_code_block,
    _has_unclosed_html_comment,
    _read_quiescent_source,
    _read_stable_source_snapshot,
    _render_matches_deck_structure,
    _source_text_is_stable_for_rebuild,
    serve_root_for_html,
    PortUnavailableError,
)
from colloquium.parse import parse_markdown


class TestServeSnapshotAndValidation:
    def test_source_text_stability_uses_balance_checks(self):
        assert _source_text_is_stable_for_rebuild("## Slide\n\nBody")
        assert not _source_text_is_stable_for_rebuild("<!-- columns: 50/50\n## Slide")
        assert not _source_text_is_stable_for_rebuild("```conversation\nmessages: []")

    def test_render_structure_accepts_matching_columns_and_rows(self):
        text = (
            "<!-- columns: 50/50 -->\n## Cols\n\nA\n\n|||\n\nB\n\n---\n"
            "<!-- rows: 40/60 -->\n## Rows\n\nTop\n\n===\n\nBottom"
        )
        deck = parse_markdown(text)
        html = _build_snapshot_html("/tmp/slides.md", text)

        assert _render_matches_deck_structure(deck, html)

    def test_render_structure_handles_slides_after_references(self, tmp_path):
        bib = tmp_path / "refs.bib"
        bib.write_text(
            "@article{key2024,\n  title={A Paper},\n  author={Author, A.},\n  year={2024}\n}\n",
            encoding="utf-8",
        )
        text = (
            "---\nbibliography: refs.bib\n---\n\n"
            "## Main\n\nCites [@key2024]\n\n---\n\n"
            "<!-- after: references -->\n<!-- columns: 40/60 -->\n## Extra\n\nA\n\n|||\n\nB"
        )
        source = tmp_path / "slides.md"
        source.write_text(text, encoding="utf-8")
        deck = parse_markdown(text)
        html = _build_snapshot_html(str(source), text)

        assert "colloquium-references-slide" in html
        assert _render_matches_deck_structure(deck, html)

    def test_render_structure_keeps_slides_that_mention_the_references_class(self, tmp_path):
        text = (
            "<!-- columns: 50/50 -->\n## Cols\n\nSee `colloquium-references-slide` "
            "and <div class=\"slide-content colloquium-references-slide\">x</div>\n\n|||\n\nB"
        )
        deck = parse_markdown(text)
        html = _build_snapshot_html(str(tmp_path / "slides.md"), text)

        assert len(deck.slides) == 1
        assert _render_matches_deck_structure(deck, html)

    def test_render_structure_rejects_missing_column_wrapper(self):
        text = "<!-- columns: 50/50 -->\n## Cols\n\nA\n\n|||\n\nB"
        deck = parse_markdown(text)
        html = '<section><h2>Cols</h2><div class="slide-content"><div class="col">A</div></div></section>'

        assert not _render_matches_deck_structure(deck, html)

    def test_render_structure_rejects_missing_rows_wrapper(self):
        text = "<!-- rows: 40/60 -->\n## Rows\n\nTop\n\n===\n\nBottom"
        deck = parse_markdown(text)
        html = '<section><h2>Rows</h2><div class="slide-content">Top Bottom</div></section>'

        assert not _render_matches_deck_structure(deck, html)

    def test_stable_source_snapshot_accepts_matching_reads(self, monkeypatch):
        reads = iter(["## Slide\n\nBody", "## Slide\n\nBody"])
        monkeypatch.setattr(
            "colloquium.serve._read_quiescent_source",
            lambda path: next(reads),
        )

        assert _read_stable_source_snapshot("slides.md", settle_seconds=0) == "## Slide\n\nBody"

    def test_stable_source_snapshot_rejects_changed_reads(self, monkeypatch):
        reads = iter(["## Slide\n\nBody", "## Slide\n\nBody changed"])
        monkeypatch.setattr(
            "colloquium.serve._read_quiescent_source",
            lambda path: next(reads),
        )

        assert _read_stable_source_snapshot("slides.md", settle_seconds=0) is None


class TestServeStabilityChecks:
    def test_closed_html_comment(self):
        text = "<!-- columns: 50/50 -->\n## Slide\n\nContent"
        assert not _has_unclosed_html_comment(text)

    def test_unclosed_html_comment(self):
        text = "<!-- footnote: editing in progress\n## Slide\n\nContent"
        assert _has_unclosed_html_comment(text)

    def test_arrow_in_content_does_not_block_rebuild(self):
        """A --> in content must NOT be treated as an unclosed comment."""
        text = "<!-- columns: 40/60 -->\n## Slide\n\nData --> Model --> Output"
        assert not _has_unclosed_html_comment(text)

    def test_stray_close_token_without_open(self):
        text = "A --> B\n\n## Slide"
        assert not _has_unclosed_html_comment(text)

    def test_no_comments_at_all(self):
        text = "## Just a slide\n\nSome content"
        assert not _has_unclosed_html_comment(text)

    def test_multiple_directives_with_arrows(self):
        text = (
            "<!-- columns: 40/60 -->\n"
            "<!-- class: highlight -->\n"
            "## Slide\n\n"
            "A --> B --> C\n\n"
            "|||\n\n"
            "![image](img.png)"
        )
        assert not _has_unclosed_html_comment(text)

    def test_unclosed_comment_after_closed_ones(self):
        text = "<!-- columns: 40/60 -->\n## Slide\n\n<!-- editing"
        assert _has_unclosed_html_comment(text)

    def test_balanced_backtick_fences(self):
        text = "```conversation\nmessages: []\n```\n\n## Slide"
        assert not _has_unclosed_fenced_code_block(text)

    def test_unclosed_backtick_fences(self):
        text = "```conversation\nmessages: []\n\n## Slide"
        assert _has_unclosed_fenced_code_block(text)

    def test_balanced_tilde_fences(self):
        text = "~~~python\nprint('hi')\n~~~\n\n## Slide"
        assert not _has_unclosed_fenced_code_block(text)

    def test_unclosed_tilde_fences(self):
        text = "~~~python\nprint('hi')\n\n## Slide"
        assert _has_unclosed_fenced_code_block(text)


class TestServePortBinding:
    def test_create_http_server_binds_loopback_with_so_reuseaddr_enabled(self):
        httpd = _create_http_server(0, http.server.SimpleHTTPRequestHandler)

        try:
            assert httpd.allow_reuse_address is True
            assert httpd.server_address[0] == "127.0.0.1"
            assert httpd.socket.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR) != 0
        finally:
            httpd.server_close()

    def test_create_http_server_rejects_port_already_in_use(self):
        class NoopHandler(socketserver.BaseRequestHandler):
            def handle(self):
                pass

        with socketserver.TCPServer(("127.0.0.1", 0), NoopHandler) as existing:
            port = existing.server_address[1]

            with pytest.raises(
                PortUnavailableError,
                match=rf"Port {port} is unavailable",
            ):
                _create_http_server(port, http.server.SimpleHTTPRequestHandler)

    @pytest.mark.parametrize("port", [99999, -1])
    def test_create_http_server_rejects_out_of_range_port(self, port):
        with pytest.raises(
            PortUnavailableError,
            match=rf"Port {port} is unavailable",
        ):
            _create_http_server(port, http.server.SimpleHTTPRequestHandler)


class TestServeLiveReload:
    @staticmethod
    def _start(tmp_path, live_reload, name="slides.html"):
        deck = tmp_path / name
        deck.write_text("<html><body><h1>Hi</h1></body></html>", encoding="utf-8")
        httpd = _create_http_server(0, _make_request_handler(str(tmp_path), str(deck), live_reload))
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        return httpd, deck, f"http://127.0.0.1:{httpd.server_address[1]}"

    def test_inject_live_reload_places_script_before_body_end(self):
        assert _inject_live_reload(b"<body>x</body></html>") == (
            b"<body>x" + _LIVE_RELOAD_SCRIPT.encode() + b"</body></html>"
        )
        assert _inject_live_reload(b"<p>x</p>") == b"<p>x</p>" + _LIVE_RELOAD_SCRIPT.encode()

    def test_served_deck_reloads_when_the_build_changes(self, tmp_path):
        httpd, deck, base = self._start(tmp_path, live_reload=True)
        try:
            html = urlopen(base + "/slides.html").read().decode("utf-8")
            assert _LIVE_RELOAD_SCRIPT in html
            assert html.endswith("</body></html>")
            assert _LIVE_RELOAD_SCRIPT not in deck.read_text(encoding="utf-8")

            first = urlopen(base + _VERSION_PATH).read().decode("ascii")
            os.utime(deck, ns=(1_000_000_000, 2_000_000_000))
            second = urlopen(base + _VERSION_PATH).read().decode("ascii")
            assert first != second
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_deck_names_with_spaces_still_get_the_script(self, tmp_path):
        httpd, deck, base = self._start(tmp_path, live_reload=True, name="my slides.html")
        try:
            html = urlopen(base + "/my%20slides.html").read().decode("utf-8")
            assert _LIVE_RELOAD_SCRIPT in html
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_no_reload_serves_the_file_untouched(self, tmp_path):
        httpd, deck, base = self._start(tmp_path, live_reload=False)
        try:
            html = urlopen(base + "/slides.html").read().decode("utf-8")
            assert html == deck.read_text(encoding="utf-8")
            with pytest.raises(Exception):
                urlopen(base + _VERSION_PATH)
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_parent_relative_assets_serve_from_ancestor_with_live_reload(self, tmp_path):
        shared = tmp_path / "common" / "logo.svg"
        shared.parent.mkdir(parents=True)
        shared.write_text("<svg/>", encoding="utf-8")

        deck_dir = tmp_path / "2026" / "talk"
        deck_dir.mkdir(parents=True)
        deck = deck_dir / "talk.html"
        deck.write_text(
            '<html><body><img src="../../common/logo.svg">'
            '<img src="../../../../does-not-exist.png"></body></html>',
            encoding="utf-8",
        )

        serve_root, rel_posix = serve_root_for_html(deck)
        # Ignores non-existent ../../../../ ref and climbs only 2 levels for existing logo.svg
        assert serve_root == tmp_path.resolve()
        assert rel_posix == "2026/talk/talk.html"

        handler = _make_request_handler(str(serve_root), str(deck), live_reload=True)
        httpd = _create_http_server(0, handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{httpd.server_address[1]}"
        try:
            html = urlopen(f"{base}/{rel_posix}").read().decode("utf-8")
            assert _LIVE_RELOAD_SCRIPT in html
            assert urlopen(f"{base}/common/logo.svg").read().decode("utf-8") == "<svg/>"
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_serve_root_handles_spaces_in_quoted_urls_and_html_entities(self, tmp_path):
        spaced = tmp_path / "common" / "my logo.png"
        spaced.parent.mkdir(parents=True)
        spaced.write_bytes(b"PNG1")
        amped = tmp_path / "common" / "a&b.png"
        amped.write_bytes(b"PNG2")

        deck_dir = tmp_path / "2026" / "talk"
        deck_dir.mkdir(parents=True)
        deck_spaced = deck_dir / "spaced.html"
        deck_spaced.write_text(
            '<style>.x{background:url("../../common/my logo.png")}</style>',
            encoding="utf-8",
        )
        root_spaced, rel_spaced = serve_root_for_html(deck_spaced)
        assert root_spaced == tmp_path.resolve()
        assert rel_spaced == "2026/talk/spaced.html"

        deck_amped = deck_dir / "amped.html"
        deck_amped.write_text(
            '<img src="../../common/a&amp;b.png">',
            encoding="utf-8",
        )
        root_amped, rel_amped = serve_root_for_html(deck_amped)
        assert root_amped == tmp_path.resolve()
        assert rel_amped == "2026/talk/amped.html"

    def test_live_rebuild_adding_parent_asset_widens_serve_root_and_redirects(self, tmp_path):
        shared = tmp_path / "common" / "logo.svg"
        shared.parent.mkdir(parents=True)
        shared.write_text("<svg>shared</svg>", encoding="utf-8")

        deck_dir = tmp_path / "talk"
        deck_dir.mkdir(parents=True)
        deck = deck_dir / "talk.html"
        deck.write_text("<html><body>initial</body></html>", encoding="utf-8")

        handler = _make_request_handler(str(deck_dir), str(deck), live_reload=True)
        httpd = _create_http_server(0, handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{httpd.server_address[1]}"
        try:
            # Initially served at /talk.html from deck_dir
            with urlopen(f"{base}/talk.html") as resp:
                assert resp.geturl() == f"{base}/talk.html"
                assert "initial" in resp.read().decode("utf-8")

            # Live rebuild adds the deck's first parent-relative asset
            deck.write_text(
                '<html><body><img src="../common/logo.svg"></body></html>',
                encoding="utf-8",
            )
            os.utime(deck, ns=(deck.stat().st_atime_ns, deck.stat().st_mtime_ns + 10_000_000))

            # Reloading the old /talk.html URL redirects to /talk/talk.html and serves ../common/logo.svg
            with urlopen(f"{base}/talk.html") as resp:
                final_url = resp.geturl()
                body = resp.read().decode("utf-8")
            assert final_url == f"{base}/talk/talk.html"
            assert _LIVE_RELOAD_SCRIPT in body
            with urlopen(urljoin(final_url, "../common/logo.svg")) as asset_resp:
                assert asset_resp.read().decode("utf-8") == "<svg>shared</svg>"
        finally:
            httpd.shutdown()
            httpd.server_close()


class TestWatcherStartup:
    def test_watcher_rebuilds_only_after_an_edit_made_while_running(self, tmp_path):
        source = tmp_path / "slides.md"
        source.write_text("## Slide\n\nBody", encoding="utf-8")
        output = tmp_path / "slides.html"
        output.write_text("built by serve()", encoding="utf-8")
        before = output.stat().st_mtime_ns
        stop = threading.Event()
        thread = threading.Thread(target=_watch_and_rebuild, args=(str(source), str(output), stop), daemon=True)
        thread.start()
        try:
            time.sleep(1.0)
            assert output.read_text(encoding="utf-8") == "built by serve()"
            assert output.stat().st_mtime_ns == before

            source.write_text("## Slide\n\nEdited", encoding="utf-8")
            time.sleep(1.0)
            assert "Edited" in output.read_text(encoding="utf-8")
        finally:
            stop.set()
            thread.join(timeout=2)


class TestWatcherStylesheet:
    def test_watcher_rebuilds_when_the_custom_css_file_changes(self, tmp_path):
        source = tmp_path / "slides.md"
        source.write_text("---\ncustom_css: slides.css\n---\n## Slide\n\nBody", encoding="utf-8")
        stylesheet = tmp_path / "slides.css"
        stylesheet.write_text(".v1 { }", encoding="utf-8")
        output = tmp_path / "slides.html"
        output.write_text("built by serve()", encoding="utf-8")
        stop = threading.Event()
        thread = threading.Thread(target=_watch_and_rebuild, args=(str(source), str(output), stop), daemon=True)
        thread.start()
        try:
            time.sleep(1.0)
            assert output.read_text(encoding="utf-8") == "built by serve()"

            stylesheet.write_text(".v2 { }", encoding="utf-8")
            time.sleep(1.0)
            html = output.read_text(encoding="utf-8")
            assert ".v2 { }" in html
            assert ".v1 { }" not in html
        finally:
            stop.set()
            thread.join(timeout=2)
