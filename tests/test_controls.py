"""Top-right controls: Copy slide PNG, PDF link (frontmatter & CSS), and Present button."""

from __future__ import annotations

import http.server
import json
import re
import struct
import subprocess
import threading
import zlib
from pathlib import Path

import pytest

from colloquium.build import build_deck, build_file, pdf_name
from colloquium.deck import Deck
from colloquium.export import _find_browser, _is_chromium_based
from colloquium.parse import parse_markdown

_browser = _find_browser()
needs_chromium = pytest.mark.skipif(
    _browser is None or not _is_chromium_based(_browser),
    reason="needs a Chromium-based browser",
)


def _make_solid_png(width: int, height: int, rgba: tuple[int, int, int, int]) -> bytes:
    """Create a tiny valid RGBA PNG without needing Pillow."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw_row = b"\x00" + bytes(rgba) * width
    compressed = zlib.compress(raw_row * height)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", compressed)
        + chunk(b"IEND", b"")
    )


def _serve_dir(directory: Path):
    done = threading.Event()
    result_box: dict = {}

    class QuietHandler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(directory), **kwargs)

        def log_message(self, format, *args):
            pass

        def do_POST(self):
            if self.path == "/__result":
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length).decode("utf-8")
                result_box["data"] = json.loads(body)
                self.send_response(204)
                self.end_headers()
                done.set()
                return
            self.send_response(404)
            self.end_headers()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, result_box, done


# --- Unit tests ---


def test_default_controls_have_copy_and_present_without_pdf():
    html = build_deck(Deck(title="Plain"))
    assert '<div class="colloquium-controls" data-pdf-default="deck.pdf">' in html
    assert 'class="colloquium-control colloquium-copy-slide"' in html
    assert 'class="colloquium-present"' in html
    assert '<a class="colloquium-control colloquium-pdf"' not in html


def test_pdf_auto_and_true_use_output_stem(tmp_path):
    src = tmp_path / "lecture.md"
    src.write_text('---\ntitle: "Talk"\npdf: auto\n---\n\n# Hello\n', encoding="utf-8")
    out = tmp_path / "lecture.html"
    build_file(str(src), str(out))
    html = out.read_text(encoding="utf-8")
    assert 'data-pdf-default="lecture.pdf"' in html
    assert '<a class="colloquium-control colloquium-pdf" href="lecture.pdf" target="_blank" rel="noopener" title="Open deck PDF">PDF</a>' in html
    # Order inside controls: Copy slide -> PDF -> Present
    copy_pos = html.index("colloquium-copy-slide")
    pdf_pos = html.index('<a class="colloquium-control colloquium-pdf"')
    present_pos = html.index('<button class="colloquium-present"')
    assert copy_pos < pdf_pos < present_pos

    deck_true = parse_markdown('---\ntitle: "Talk"\npdf: true\n---\n\n# Hello\n')
    html_true = build_deck(deck_true, output_stem="seminar")
    assert 'href="seminar.pdf"' in html_true


def test_pdf_explicit_path_url_and_false():
    deck_rel = parse_markdown('---\ntitle: "T"\npdf: assets/handout.pdf\n---\n\n## S\n')
    assert 'href="assets/handout.pdf"' in build_deck(deck_rel)

    deck_url = parse_markdown('---\ntitle: "T"\npdf: https://example.com/slides.pdf\n---\n\n## S\n')
    assert 'href="https://example.com/slides.pdf"' in build_deck(deck_url)

    deck_false = parse_markdown('---\ntitle: "T"\npdf: false\n---\n\n## S\n')
    assert '<a class="colloquium-control colloquium-pdf"' not in build_deck(deck_false)

    deck_none = parse_markdown('---\ntitle: "T"\npdf: none\n---\n\n## S\n')
    assert '<a class="colloquium-control colloquium-pdf"' not in build_deck(deck_none)


def test_pdf_round_trips_in_markdown():
    deck_auto = parse_markdown('---\ntitle: "T"\npdf: auto\n---\n\n## S\n')
    assert "pdf: auto" in deck_auto.to_markdown()

    deck_path = parse_markdown('---\ntitle: "T"\npdf: custom.pdf\n---\n\n## S\n')
    assert 'pdf: "custom.pdf"' in deck_path.to_markdown()

    deck_off = Deck(title="T")
    assert "pdf:" not in deck_off.to_markdown()


def test_pdf_name_helper():
    assert pdf_name("talk") == "talk.pdf"


def test_controls_hidden_in_fullscreen_print_and_capture():
    html = build_deck(Deck(title="Plain"))
    assert ":fullscreen .colloquium-controls" in html
    assert ".colloquium-capture .colloquium-controls" in html
    # On touch/mobile devices (coarse pointer, no hover): hide the fullscreen
    # Present button (and embedded iframe controls), while keeping Copy slide
    # and PDF visible at full opacity in the top-right.
    mobile_section = html.split("@media (hover: none) and (pointer: coarse)", 1)[1].split("/* =====", 1)[0]
    hide_rule = mobile_section.split("}", 1)[0]
    assert ".colloquium-present" in hide_rule
    assert "body.colloquium-embedded .colloquium-controls" in hide_rule
    assert "display: none !important" in hide_rule
    # Top-level .colloquium-controls stays visible for Copy slide / PDF
    assert "\n    .colloquium-controls," not in hide_rule
    assert ".colloquium-control {" in mobile_section
    assert "opacity: 1;" in mobile_section
    # Hidden inside @media print block
    print_section = html.split("@media print", 1)[1]
    assert ".colloquium-controls" in print_section


# --- Real-browser layout, CSS --colloquium-pdf, and PNG copy checks ---


@needs_chromium
def test_controls_geometry_and_css_pdf_setting_in_browser(tmp_path):
    """Measure button alignment, shapes, and --colloquium-pdf CSS override in Chromium."""
    deck_css = parse_markdown(
        '---\n'
        'title: "Controls Test"\n'
        'custom_css: |\n'
        '  :root { --colloquium-pdf: url("custom/deck.pdf"); }\n'
        '  .colloquium-control, .colloquium-present { opacity: 1 !important; }\n'
        '---\n\n'
        '# Controls Test\n'
    )
    page = tmp_path / "talk.html"
    measure_script = """
<script>
window.addEventListener('load', () => {
    const copy = document.querySelector('.colloquium-copy-slide');
    const pdf = document.querySelector('.colloquium-pdf');
    const present = document.querySelector('.colloquium-present');
    const rCopy = copy.getBoundingClientRect();
    const rPdf = pdf.getBoundingClientRect();
    const rPresent = present.getBoundingClientRect();
    const sCopy = getComputedStyle(copy);
    const sPdf = getComputedStyle(pdf);
    const sPresent = getComputedStyle(present);
    const pre = document.createElement('pre');
    pre.id = 'measure';
    pre.textContent = JSON.stringify({
        pdfHref: pdf.getAttribute('href'),
        order: Array.from(document.querySelector('.colloquium-controls').children).map(el => el.className),
        copy: { top: rCopy.top, left: rCopy.left, right: rCopy.right, width: rCopy.width, height: rCopy.height, radius: parseFloat(sCopy.borderRadius) },
        pdf: { top: rPdf.top, left: rPdf.left, right: rPdf.right, width: rPdf.width, height: rPdf.height, radius: parseFloat(sPdf.borderRadius) },
        present: { top: rPresent.top, left: rPresent.left, right: rPresent.right, width: rPresent.width, height: rPresent.height, radius: sPresent.borderRadius },
    });
    document.body.appendChild(pre);
});
</script></body>"""
    html = build_deck(deck_css, output_stem="talk")
    html = re.sub(r'<link[^>]+href="https://[^"]+"[^>]*>', "", html)
    html = re.sub(r'<script[^>]+src="https://[^"]+"[^>]*></script>', "", html)
    page.write_text(html.replace("</body>", measure_script), encoding="utf-8")

    dom = subprocess.run(
        [
            _browser,
            "--headless=new",
            "--disable-gpu",
            "--window-size=1280,720",
            "--virtual-time-budget=5000",
            "--dump-dom",
            page.as_uri(),
        ],
        capture_output=True,
        text=True,
        timeout=120,
    ).stdout
    match = re.search(r'<pre id="measure">(.*?)</pre>', dom, re.S)
    assert match, "measuring script did not run"
    data = json.loads(match.group(1))

    # --colloquium-pdf CSS property created the PDF link with unwrapped path
    assert data["pdfHref"] == "custom/deck.pdf"
    assert len(data["order"]) == 3
    assert "colloquium-copy-slide" in data["order"][0]
    assert "colloquium-pdf" in data["order"][1]
    assert "colloquium-present" in data["order"][2]

    # Left-to-right order: Copy slide -> PDF -> Present
    assert data["copy"]["right"] < data["pdf"]["left"]
    assert data["pdf"]["right"] < data["present"]["left"]

    # Top-aligned with the top edge (16px)
    assert data["copy"]["top"] == pytest.approx(16.0, abs=0.5)
    assert data["pdf"]["top"] == pytest.approx(16.0, abs=0.5)
    assert data["present"]["top"] == pytest.approx(16.0, abs=0.5)

    # Rounded rectangles smaller than the bigger circular play button
    assert data["copy"]["height"] == pytest.approx(data["pdf"]["height"], abs=0.5)
    assert data["copy"]["height"] < data["present"]["height"]
    assert data["present"]["width"] == pytest.approx(40.0, abs=0.5)
    assert data["present"]["height"] == pytest.approx(40.0, abs=0.5)
    assert 0 < data["copy"]["radius"] < data["copy"]["height"] / 2
    assert 0 < data["pdf"]["radius"] < data["pdf"]["height"] / 2


@needs_chromium
def test_render_current_slide_png_produces_crisp_styled_image(tmp_path):
    """Verify on-demand slide-to-PNG rendering produces a 2560x1440 PNG with theme colors & local images."""
    # Create a distinct crimson local PNG image so we can verify it renders inside the capture.
    img_path = tmp_path / "swatch.png"
    img_path.write_bytes(_make_solid_png(120, 120, (220, 38, 38, 255)))

    deck_md = (
        '---\n'
        'title: "PNG Render Test"\n'
        'pdf: auto\n'
        'custom_css: |\n'
        '  :root {\n'
        '    --colloquium-bg: #E3EEEA;\n'
        '    --colloquium-heading: #0B1A14;\n'
        '    --colloquium-accent: #4AA691;\n'
        '  }\n'
        '---\n\n'
        '## Slide PNG Render\n\n'
        '![Crimson swatch](swatch.png)\n'
    )
    deck = parse_markdown(deck_md)
    html = build_deck(deck, output_stem="demo")
    # Strip external CDN links/scripts so the browser test never flakes waiting
    # on network fetches inside Chromium's virtual-time budget.
    html = re.sub(r'<link[^>]+href="https://[^"]+"[^>]*>', "", html)
    html = re.sub(r'<script[^>]+src="https://[^"]+"[^>]*></script>', "", html)

    capture_script = """
<script>
window.addEventListener('load', async () => {
    let payload;
    try {
        const blob = await window.colloquium._renderCurrentSlidePng(2);
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        // Decode back onto a canvas to verify dimensions and sampled pixels
        const url = URL.createObjectURL(blob);
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        // Sample background corner pixel (expected #E3EEEA => 227, 238, 234)
        const bg = Array.from(ctx.getImageData(10, 10, 1, 1).data);
        // Check that crimson pixels from swatch.png appear somewhere in the slide
        const frame = ctx.getImageData(0, 0, c.width, c.height).data;
        let crimsonPixels = 0;
        for (let i = 0; i < frame.length; i += 16) {
            if (frame[i] > 200 && frame[i + 1] < 60 && frame[i + 2] < 60 && frame[i + 3] > 240) {
                crimsonPixels++;
            }
        }
        payload = {
            ok: true,
            type: blob.type,
            size: bytes.length,
            magic: Array.from(bytes.slice(0, 4)),
            width: img.naturalWidth,
            height: img.naturalHeight,
            bg,
            crimsonPixels,
        };
    } catch (err) {
        payload = { ok: false, error: String(err && err.stack || err) };
    }
    // Report back over HTTP so the test waits on real wall-clock completion
    // of canvas.toBlob() instead of Chromium's accelerated virtual-time budget.
    await fetch('/__result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
});
</script></body>"""
    (tmp_path / "demo.html").write_text(html.replace("</body>", capture_script), encoding="utf-8")

    server, result_box, done = _serve_dir(tmp_path)
    proc = None
    try:
        port = server.server_address[1]
        url = f"http://127.0.0.1:{port}/demo.html"
        proc = subprocess.Popen(
            [
                _browser,
                "--headless=new",
                "--disable-gpu",
                "--window-size=1280,720",
                url,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        assert done.wait(timeout=30), "PNG render script did not post result in time"
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        server.shutdown()
        server.server_close()

    result = result_box["data"]
    assert result["ok"], result.get("error")
    assert result["type"] == "image/png"
    assert result["magic"] == [137, 80, 78, 71]
    assert result["width"] == 2560
    assert result["height"] == 1440
    # Background matches --colloquium-bg (#E3EEEA = 227, 238, 234)
    assert result["bg"][:3] == [227, 238, 234]
    # Embedded local PNG swatch rendered into the slide PNG
    assert result["crimsonPixels"] > 100
