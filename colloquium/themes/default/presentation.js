/**
 * Colloquium Presentation Engine
 * 16:9 scaled canvas, keyboard/click/touch navigation, hash routing, fullscreen
 * Slide picker (grouped by chapter) + per-slide footer
 */
class ColloquiumPresentation {
    constructor() {
        this.deck = document.querySelector('.colloquium-deck');
        this.slides = Array.from(document.querySelectorAll('.slide'));
        this.currentIndex = 0;
        this.totalSlides = this.slides.length;
        this.chapters = this._readChapters();
        this._iframeKeyboardRelayDocuments = new WeakSet();
        this.slideNumberBuffer = '';
        this.slideNumberTimer = null;
        this.slideNumberCommitDelay = 700;
        this._copyingSlidePng = false;
        this._assetDataUrlCache = new Map();
        this._stylesheetCache = new Map();

        if (this._isEmbedded()) {
            document.body.classList.add('colloquium-embedded');
        }

        // Fragment state: current revealed fragment index per slide (0 = none)
        this.fragmentStates = this.slides.map(() => 0);
        this.fragmentCounts = this.slides.map(
            s => parseInt(s.getAttribute('data-fragment-count') || '0', 10)
        );

        // Reference dimensions (16:9)
        this.width = 1280;
        this.height = 720;

        // Capture mode — hide UI chrome for headless screenshots
        if (new URLSearchParams(location.search).has('capture')) {
            document.body.classList.add('colloquium-capture');
        }

        if (this.totalSlides === 0) return;

        this.deck.setAttribute('tabindex', '-1');
        this.progressBar = document.querySelector('.colloquium-progress-bar');
        // The bar fills on the last main slide (generated references included);
        // `after: references` slides past it keep it full.
        const mainSlides = parseInt(this.progressBar && this.progressBar.parentElement.dataset.mainSlides, 10);
        this.mainSlides = mainSlides >= 1 ? Math.min(mainSlides, this.totalSlides) : this.totalSlides;
        this.pickerTrigger = document.querySelector('.colloquium-picker-trigger');
        this.pickerTriggerCount = this.pickerTrigger
            ? this.pickerTrigger.querySelector('.colloquium-picker-trigger-count')
            : null;
        this.pickerOpen = false;

        this._scaleDeck();
        window.addEventListener('resize', () => this._scaleDeck());

        this._createPicker();
        this._bindFooter();
        this._bindPickerTrigger();
        this._bindPdfLink();
        this._bindCopySlide();
        this._bindPresent();
        this._bindKeyboard();
        this._bindIframes();
        this._bindImageZoom();
        this._bindClick();
        this._bindTouch();
        this._bindHashChange();

        // Navigate to hash or first slide
        const hash = parseInt(location.hash.replace('#', ''), 10);
        if (hash >= 1 && hash <= this.totalSlides) {
            this.goTo(hash - 1);
        } else {
            this.goTo(0);
        }
    }

    _isEmbedded() {
        try {
            return window.self !== window.top;
        } catch (_) {
            return true;
        }
    }

    /**
     * Check each slide for content overflow and add a visual warning.
     * Temporarily shows all slides to measure, then restores.
     */
    _checkOverflow() {
        const origDisplay = this.slides.map(s => s.style.display);
        this.slides.forEach(s => s.style.display = 'flex');

        this.slides.forEach((slide, i) => {
            if (slide.scrollHeight > slide.clientHeight + 2) {
                const warn = document.createElement('div');
                warn.className = 'colloquium-overflow-warn';
                warn.title = `Slide ${i + 1} content overflows`;
                slide.appendChild(warn);
            }
        });

        this.slides.forEach((s, i) => s.style.display = origDisplay[i]);
    }

    /**
     * Scale the 1280x720 deck to fit the viewport while maintaining 16:9 aspect ratio.
     * Centers the deck with black letterbox/pillarbox bars.
     */
    _scaleDeck() {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const scale = Math.min(vw / this.width, vh / this.height);

        const scaledW = this.width * scale;
        const scaledH = this.height * scale;
        const offsetX = (vw - scaledW) / 2;
        const offsetY = (vh - scaledH) / 2;

        this.deck.style.transform = `translate(${offsetX}px, ${offsetY}px) scale(${scale})`;

        if (window.colloquiumFitCaptionedFiguresIn) {
            requestAnimationFrame(() => {
                window.colloquiumFitCaptionedFiguresIn(this.slides[this.currentIndex]);
            });
        }
    }

    goTo(index, showAllFragments = false) {
        if (index < 0 || index >= this.totalSlides) return;
        this._closeImageZoom(true);

        // Cancel any pending numeric jump. The numeric commit path clears the
        // buffer before calling goTo, so this is a no-op there; every other
        // navigation path (click, touch, hash, picker, arrows) cancels a stale
        // digit that would otherwise fire later and snap the deck unexpectedly.
        this._clearSlideNumberBuffer();

        this.slides[this.currentIndex].classList.remove('active');
        this.currentIndex = index;
        this.slides[this.currentIndex].classList.add('active');

        // Set fragment state
        if (showAllFragments) {
            this.fragmentStates[index] = this.fragmentCounts[index];
        } else {
            this.fragmentStates[index] = 0;
        }
        this._updateFragments(index);

        if (window.colloquiumFitDisplayMathIn) {
            requestAnimationFrame(() => {
                window.colloquiumFitDisplayMathIn(this.slides[this.currentIndex]);
            });
        }
        if (window.colloquiumFitCaptionedFiguresIn) {
            requestAnimationFrame(() => {
                window.colloquiumFitCaptionedFiguresIn(this.slides[this.currentIndex]);
            });
        }

        // Update hash
        history.replaceState(null, '', '#' + (this.currentIndex + 1));

        // Update progress bar
        if (this.progressBar) {
            const progress = this.mainSlides > 1
                ? Math.min(this.currentIndex / (this.mainSlides - 1), 1) * 100
                : 100;
            this.progressBar.style.width = progress + '%';
        }

        this._updatePickerTrigger();
        if (this.pickerOpen) this._syncPicker();
    }

    next() {
        // Fragment steps bypass goTo, so cancel any pending numeric jump here
        // too (click/swipe advancing a fragment must not let a stale digit fire).
        this._clearSlideNumberBuffer();
        const fc = this.fragmentCounts[this.currentIndex];
        const fs = this.fragmentStates[this.currentIndex];
        if (fc > 0 && fs < fc) {
            this.fragmentStates[this.currentIndex] = fs + 1;
            this._updateFragments(this.currentIndex);
        } else {
            this.goTo(this.currentIndex + 1);
        }
    }

    prev() {
        this._clearSlideNumberBuffer();
        const fs = this.fragmentStates[this.currentIndex];
        if (fs > 0) {
            this.fragmentStates[this.currentIndex] = fs - 1;
            this._updateFragments(this.currentIndex);
        } else {
            this.goTo(this.currentIndex - 1, true);
        }
    }

    // Jump-style navigation lands with all fragments revealed: jumping means
    // skimming or referencing finished content, not presenting the build-up.
    // Only Right/Left (next/prev) step through fragments.
    nextSlide() {
        this.goTo(this.currentIndex + 1, true);
    }

    prevSlide() {
        this.goTo(this.currentIndex - 1, true);
    }

    first() {
        this.goTo(0);
    }

    last() {
        this.goTo(this.totalSlides - 1, true);
    }

    // --- Numeric Slide Jump ---

    _handleSlideNumberKey(e) {
        if (e.metaKey || e.ctrlKey || e.altKey) return false;

        if (/^\d$/.test(e.key)) {
            e.preventDefault();
            this._appendSlideNumberDigit(e.key);
            return true;
        }

        if (!this.slideNumberBuffer) return false;

        if (e.key === 'Enter') {
            e.preventDefault();
            this._commitSlideNumberBuffer();
            return true;
        }

        if (e.key === 'Backspace') {
            e.preventDefault();
            this._removeSlideNumberDigit();
            return true;
        }

        if (e.key === 'Escape') {
            e.preventDefault();
            this._clearSlideNumberBuffer();
            return true;
        }

        this._clearSlideNumberBuffer();
        return false;
    }

    _appendSlideNumberDigit(digit) {
        this.slideNumberBuffer += digit;
        clearTimeout(this.slideNumberTimer);

        const maxDigits = String(this.totalSlides).length;
        if (this.slideNumberBuffer.length >= maxDigits) {
            this._commitSlideNumberBuffer();
            return;
        }

        this.slideNumberTimer = setTimeout(() => {
            this._commitSlideNumberBuffer();
        }, this.slideNumberCommitDelay);
    }

    _removeSlideNumberDigit() {
        this.slideNumberBuffer = this.slideNumberBuffer.slice(0, -1);
        clearTimeout(this.slideNumberTimer);

        if (this.slideNumberBuffer) {
            this.slideNumberTimer = setTimeout(() => {
                this._commitSlideNumberBuffer();
            }, this.slideNumberCommitDelay);
        }
    }

    _commitSlideNumberBuffer() {
        if (!this.slideNumberBuffer) return;

        const slideNumber = parseInt(this.slideNumberBuffer, 10);
        this._clearSlideNumberBuffer();

        if (slideNumber >= 1 && slideNumber <= this.totalSlides) {
            if (this.pickerOpen) this._closePicker();
            this.goTo(slideNumber - 1, true);
        } else {
            this._showToast('No slide ' + slideNumber);
        }
    }

    _clearSlideNumberBuffer() {
        this.slideNumberBuffer = '';
        clearTimeout(this.slideNumberTimer);
        this.slideNumberTimer = null;
    }

    // --- Fragment Management ---

    _updateFragments(slideIndex) {
        const slide = this.slides[slideIndex];
        const currentStep = this.fragmentStates[slideIndex];
        const fragments = slide.querySelectorAll('[data-fragment-index]');
        fragments.forEach(el => {
            const idx = parseInt(el.getAttribute('data-fragment-index'), 10);
            el.classList.toggle('visible', idx <= currentStep);
        });
    }

    // --- Slide Picker ---

    _headingText(heading) {
        // Multi-line titles break with <br>; read them as one line.
        return Array.from(heading.childNodes)
            .map((node) => node.nodeName === 'BR' ? ' ' : node.textContent)
            .join('').replace(/\s+/g, ' ').trim();
    }

    _getSlideTitle(slide, i) {
        const h1 = slide.querySelector('h1');
        if (h1) return this._headingText(h1);
        const h2 = slide.querySelector('h2');
        if (h2) return this._headingText(h2);
        const img = slide.querySelector('img[alt]');
        if (img && img.alt) return img.alt;
        const text = slide.textContent.trim();
        if (text) return text.substring(0, 50) + (text.length > 50 ? '…' : '');
        return 'Slide ' + (i + 1);
    }

    // --- Chapters ---

    // Chapters come from data-chapter attributes written at build time:
    // [{ title, start, end }] with inclusive 0-based slide indices.
    _readChapters() {
        const chapters = [];
        this.slides.forEach((slide, i) => {
            const chapterIndex = this._chapterOf(slide);
            if (chapterIndex < 0) return;
            if (!chapters[chapterIndex]) {
                chapters[chapterIndex] = {
                    title: slide.getAttribute('data-chapter-title') || this._getSlideTitle(slide, i),
                    start: i,
                    end: i,
                };
            }
            chapters[chapterIndex].end = i;
        });
        return chapters;
    }

    _chapterOf(slide) {
        const value = slide.getAttribute('data-chapter');
        return value === null ? -1 : parseInt(value, 10);
    }

    _createPicker() {
        this.overlay = document.createElement('div');
        this.overlay.className = 'colloquium-picker-overlay';

        const picker = document.createElement('div');
        picker.className = 'colloquium-picker';
        // With chapters, slide rows keep the caret column empty so every title aligns.
        if (this.chapters.length) picker.classList.add('colloquium-picker--chapters');

        this.pickerItems = [];
        this.pickerChapters = [];

        this.slides.forEach((slide, i) => {
            const btn = document.createElement('button');
            btn.className = 'colloquium-picker-item';
            btn.innerHTML =
                '<span class="colloquium-picker-title">' + this._getSlideTitle(slide, i) + '</span>' +
                '<span class="colloquium-picker-num">' + (i + 1) + '</span>';
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.goTo(i, true);
                this._closePicker();
            });
            this.pickerItems.push(btn);

            const chapterIndex = this._chapterOf(slide);
            if (chapterIndex < 0) {
                picker.appendChild(btn);
                return;
            }
            if (!this.pickerChapters[chapterIndex]) {
                this.pickerChapters[chapterIndex] = this._createPickerChapter(chapterIndex);
                picker.appendChild(this.pickerChapters[chapterIndex].group);
            }
            this.pickerChapters[chapterIndex].list.appendChild(btn);
        });

        this.overlay.appendChild(picker);
        document.body.appendChild(this.overlay);

        // Close on click outside the picker card
        this.overlay.addEventListener('click', (e) => {
            if (e.target === this.overlay) {
                this._closePicker();
            }
        });
    }

    _createPickerChapter(chapterIndex) {
        const chapter = this.chapters[chapterIndex];
        const group = document.createElement('div');
        group.className = 'colloquium-picker-chapter';

        const header = document.createElement('button');
        header.className = 'colloquium-picker-chapter-header';
        header.setAttribute('aria-expanded', 'false');

        const toggle = document.createElement('span');
        toggle.className = 'colloquium-picker-chapter-toggle';
        toggle.setAttribute('aria-hidden', 'true');
        const title = document.createElement('span');
        title.className = 'colloquium-picker-title';
        title.textContent = chapter.title;
        const range = document.createElement('span');
        range.className = 'colloquium-picker-chapter-range';
        range.textContent = chapter.start === chapter.end
            ? String(chapter.start + 1)
            : (chapter.start + 1) + '–' + (chapter.end + 1);
        header.append(toggle, title, range);

        const list = document.createElement('div');
        list.className = 'colloquium-picker-chapter-slides';

        header.addEventListener('click', (e) => {
            e.stopPropagation();
            this._setPickerChapterExpanded(chapterIndex, !group.classList.contains('expanded'));
        });

        group.append(header, list);
        return { group, header, list };
    }

    _setPickerChapterExpanded(chapterIndex, expanded) {
        const entry = this.pickerChapters[chapterIndex];
        if (!entry) return;
        entry.group.classList.toggle('expanded', expanded);
        entry.header.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }

    _openPicker() {
        // Opening the picker cancels a pending numeric jump — otherwise the
        // stale timer fires mid-browse, closing the picker and jumping away.
        this._clearSlideNumberBuffer();

        this.overlay.classList.add('active');
        this.pickerOpen = true;
        this._syncPicker();
    }

    // Highlight the current slide, expand only its chapter, and scroll it into
    // view. Runs on open and after every navigation while the picker is open,
    // since keyboard navigation stays live behind it.
    _syncPicker() {
        this.pickerItems.forEach((btn, i) => {
            btn.classList.toggle('current', i === this.currentIndex);
        });

        const currentChapter = this._chapterOf(this.slides[this.currentIndex]);
        this.pickerChapters.forEach((entry, chapterIndex) => {
            this._setPickerChapterExpanded(chapterIndex, chapterIndex === currentChapter);
            entry.header.classList.toggle('current', chapterIndex === currentChapter);
        });

        const current = this.pickerItems[this.currentIndex];
        if (current) {
            current.scrollIntoView({ block: 'center' });
        }
    }

    _closePicker() {
        // Dismissing the picker also cancels a pending numeric jump (the
        // commit path clears its buffer before closing, so this is a no-op
        // there).
        this._clearSlideNumberBuffer();
        this.overlay.classList.remove('active');
        this.pickerOpen = false;
    }

    _togglePicker() {
        if (this.pickerOpen) {
            this._closePicker();
        } else {
            this._openPicker();
        }
    }

    _updatePickerTrigger() {
        if (!this.pickerTriggerCount) return;
        this.pickerTriggerCount.textContent = (this.currentIndex + 1) + ' / ' + this.totalSlides;
    }

    _bindFooter() {
        // The entire right footer zone is the picker trigger.
        document.querySelectorAll('.colloquium-footer-nav').forEach((target) => {
            target.addEventListener('click', (e) => {
                e.stopPropagation();
                this._togglePicker();
            });
        });
    }

    _bindPickerTrigger() {
        if (!this.pickerTrigger) return;
        this.pickerTrigger.addEventListener('click', (e) => {
            e.stopPropagation();
            this._togglePicker();
        });
    }

    _bindPdfLink() {
        const controls = document.querySelector('.colloquium-controls');
        if (!controls) return;

        // Allow CSS custom property `--colloquium-pdf` to configure or override
        // the PDF button href (e.g. `--colloquium-pdf: "talk.pdf"`, `url("talk.pdf")`,
        // `auto`, or `none`).
        const rawCss = getComputedStyle(document.documentElement)
            .getPropertyValue('--colloquium-pdf');
        const parsed = this._parseCssUrlValue(rawCss);
        let link = controls.querySelector('.colloquium-pdf');

        if (parsed) {
            const lower = parsed.toLowerCase();
            if (lower === 'none' || lower === 'false') {
                if (link) link.remove();
                return;
            }
            const href = (lower === 'auto' || lower === 'true')
                ? this._defaultPdfHref(controls)
                : parsed;
            if (!link) {
                link = document.createElement('a');
                link.className = 'colloquium-control colloquium-pdf';
                link.target = '_blank';
                link.rel = 'noopener';
                link.title = 'Open deck PDF';
                link.textContent = 'PDF';
                const present = controls.querySelector('.colloquium-present');
                controls.insertBefore(link, present || null);
            }
            link.setAttribute('href', href);
        }

        if (link) {
            link.addEventListener('click', (e) => {
                e.stopPropagation();
            });
        }
    }

    _parseCssUrlValue(raw) {
        if (!raw) return '';
        let val = raw.trim();
        if (!val) return '';
        const urlMatch = val.match(/^url\(\s*(.*)\s*\)$/i);
        if (urlMatch) {
            val = urlMatch[1].trim();
        }
        if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
        ) {
            val = val.slice(1, -1).trim();
        }
        return val;
    }

    _defaultPdfHref(controls) {
        const fromAttr = controls && controls.getAttribute('data-pdf-default');
        if (fromAttr) return fromAttr;
        const name = (location.pathname.split('/').pop() || '').replace(/\.html?$/i, '');
        return (name || 'deck') + '.pdf';
    }

    _bindCopySlide() {
        this.copySlideBtn = document.querySelector('.colloquium-copy-slide');
        if (!this.copySlideBtn) return;
        this.copySlideBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._copyCurrentSlidePng();
        });
    }

    _bindPresent() {
        const btn = document.querySelector('.colloquium-present');
        if (btn) {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this._toggleFullscreen();
            });
        }
    }

    // --- Navigation Bindings ---

    _bindKeyboard() {
        document.addEventListener('keydown', (e) => {
            if (this._isTextInputTarget(e.target)) return;
            this._handleNavigationKey(e);
        });
    }

    _isTextInputTarget(target) {
        if (!target || !target.tagName) return false;
        if (target.isContentEditable) return true;
        return ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
    }

    _handleNavigationKey(e) {
        if (this.zoomed) {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            e.preventDefault();
            this._closeImageZoom();
            return;
        }
        if (this._handleSlideNumberKey(e)) return;

        switch (e.key) {
            // Left/Right (and Space/PageDown) step through fragments then
            // slides — the familiar PowerPoint/Keynote "advance" axis.
            case 'ArrowRight':
            case ' ':
            case 'PageDown':
                e.preventDefault();
                this.next();
                break;
            case 'ArrowLeft':
            case 'PageUp':
                e.preventDefault();
                this.prev();
                break;
            // Up/Down jump whole slides, skipping fragments — a fast axis for
            // moving past fragment-heavy slides.
            case 'ArrowDown':
                e.preventDefault();
                this.nextSlide();
                break;
            case 'ArrowUp':
                e.preventDefault();
                this.prevSlide();
                break;
            case 'Home':
                e.preventDefault();
                this.first();
                break;
            case 'End':
                e.preventDefault();
                this.last();
                break;
            case 'c':
            case 'C':
                // Plain 'c' copies the current slide's markdown source.
                // Leave Cmd/Ctrl+C alone so the browser can copy selected text.
                if (e.metaKey || e.ctrlKey || e.altKey) return;
                e.preventDefault();
                this._copyCurrentSlideMarkdown();
                break;
            case 'f':
            case 'F':
                e.preventDefault();
                this._toggleFullscreen();
                break;
            case 'Escape':
                if (this.pickerOpen) {
                    this._closePicker();
                } else if (document.fullscreenElement) {
                    document.exitFullscreen();
                }
                break;
        }
    }

    _bindIframes() {
        document.querySelectorAll('iframe.colloquium-iframe').forEach((iframe) => {
            this._bindIframeKeyboardRelay(iframe);
            iframe.addEventListener('load', () => this._bindIframeKeyboardRelay(iframe));
            iframe.addEventListener('focus', () => this._recoverFocusFromIframe(iframe));
        });
    }

    _bindIframeKeyboardRelay(iframe) {
        if (iframe.dataset.colloquiumPreserveKeyboard === 'false') return false;

        try {
            const iframeDocument = iframe.contentWindow && iframe.contentWindow.document;
            if (!iframeDocument) return false;
            if (this._iframeKeyboardRelayDocuments.has(iframeDocument)) return true;

            iframeDocument.addEventListener('keydown', (e) => {
                if (this._isTextInputTarget(e.target)) return;
                this._handleNavigationKey(e);
            });
            this._iframeKeyboardRelayDocuments.add(iframeDocument);
            return true;
        } catch (_) {
            // Cross-origin frames cannot expose their keyboard events to the parent deck.
            return false;
        }
    }

    _recoverFocusFromIframe(iframe) {
        if (iframe.dataset.colloquiumPreserveKeyboard === 'false') return;
        if (this._bindIframeKeyboardRelay(iframe)) return;

        setTimeout(() => {
            if (document.activeElement === iframe) {
                iframe.blur();
                window.focus();
                this.deck.focus({ preventScroll: true });
            }
        }, 0);
    }

    _bindClick() {
        // Track the pointer-down position so we can tell a click from a drag.
        // A drag (mouse moved between down and up) means the user was selecting
        // text or otherwise interacting, not trying to advance the slide.
        let downX = 0;
        let downY = 0;
        const DRAG_THRESHOLD = 8; // px of movement that counts as a drag, not a click
        document.addEventListener('mousedown', (e) => {
            downX = e.clientX;
            downY = e.clientY;
        });

        document.addEventListener('click', (e) => {
            if (this.zoomed) {
                this._closeImageZoom();
                return;
            }

            // Handle citation links — navigate to the slide containing the target ref
            const citeLink = e.target.closest('a.colloquium-cite');
            if (citeLink) {
                e.preventDefault();
                e.stopPropagation();
                const href = citeLink.getAttribute('href');
                if (href && href.startsWith('#')) {
                    const target = document.getElementById(href.slice(1));
                    if (target) {
                        const slide = target.closest('.slide');
                        if (slide) {
                            const idx = this.slides.indexOf(slide);
                            if (idx >= 0) this.goTo(idx);
                        }
                    }
                }
                return;
            }

            // Ignore clicks on links, interactive elements, footer, and picker
            if (e.target.closest('a, button, input, textarea, select, .colloquium-footer, .colloquium-picker-overlay, .colloquium-controls, .colloquium-present, .colloquium-picker-trigger')) return;

            // Don't navigate if the user is highlighting/copying text. A drag
            // (pointer moved between down and up) or a live text selection both
            // mean "select", not "next slide".
            const dragDistance = Math.hypot(e.clientX - downX, e.clientY - downY);
            if (dragDistance > DRAG_THRESHOLD) return;
            // A multi-click (double/triple) is a word/paragraph selection gesture,
            // not navigation. This catches the later clicks of a multi-click; the
            // very first click can't be distinguished without deferring all
            // navigation, which we avoid so slide clicks stay snappy.
            if (e.detail > 1) return;
            const selection = window.getSelection();
            if (selection && !selection.isCollapsed && selection.toString().trim()) return;

            const img = this._zoomableImage(e);
            if (img) {
                this._openImageZoom(img);
                return;
            }

            const x = e.clientX / window.innerWidth;
            if (x < 0.33) {
                this.prev();
            } else {
                this.next();
            }
        });
    }

    // --- Image zoom (frontmatter `image_zoom: true`) ---

    _bindImageZoom() {
        this.zoomed = null;
        this.imageZoom = document.body.classList.contains('colloquium-image-zoom');
        if (!this.imageZoom) return;
        // The target rectangle depends on the viewport, so it is stale after a resize.
        window.addEventListener('resize', () => this._closeImageZoom(true));

        // The zoom-in cursor follows the picture, not the <img> box, so it is
        // set from the pointer position instead of a CSS rule on the image.
        let hovered = null;
        document.addEventListener('mousemove', (e) => {
            const img = this.zoomed ? null : this._zoomableImage(e);
            if (img === hovered) return;
            if (hovered) hovered.classList.remove('colloquium-zoom-hover');
            if (img) img.classList.add('colloquium-zoom-hover');
            hovered = img;
        });
    }

    // The image under a mouse event, if a click there should zoom it. The
    // pointer must be on the picture itself: an <img> box can be much larger
    // than its picture, and the empty part still advances the slide.
    _zoomableImage(e) {
        if (!this.imageZoom) return null;
        const img = e.target.closest('img');
        if (!img || img.closest('a, .colloquium-footer, .no-zoom')) return null;
        if (img.closest('.slide') !== this.slides[this.currentIndex]) return null;
        const rect = this._imageContentRect(img, getComputedStyle(img));
        const onPicture = e.clientX >= rect.left && e.clientX <= rect.left + rect.width
            && e.clientY >= rect.top && e.clientY <= rect.top + rect.height;
        return onPicture ? img : null;
    }

    // With object-fit: contain (as in figure columns), the picture is smaller
    // than the <img> box and placed by object-position. Zoom from the picture.
    _imageContentRect(img, style) {
        const box = img.getBoundingClientRect();
        if (style.objectFit !== 'contain' || !img.naturalWidth) return box;
        const fit = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
        const width = img.naturalWidth * fit;
        const height = img.naturalHeight * fit;
        const [x, y] = style.objectPosition.split(' ');
        const offset = (pos, free) => pos.endsWith('%')
            ? free * parseFloat(pos) / 100
            : parseFloat(pos) * box.width / img.offsetWidth;
        return {
            left: box.left + offset(x, box.width - width),
            top: box.top + offset(y, box.height - height),
            width,
            height,
        };
    }

    _openImageZoom(img) {
        const style = getComputedStyle(img);
        const rect = this._imageContentRect(img, style);
        if (!rect.width || !rect.height) return;

        const overlay = document.createElement('div');
        overlay.className = 'colloquium-zoom-overlay';

        const clone = document.createElement('img');
        clone.className = 'colloquium-zoom-image';
        clone.src = img.currentSrc || img.src;
        clone.alt = img.alt;
        Object.assign(clone.style, {
            objectFit: style.objectFit,
            objectPosition: style.objectPosition,
            top: `${rect.top}px`,
            left: `${rect.left}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
        });

        document.body.append(overlay, clone);
        img.classList.add('colloquium-zoom-source');
        this.zoomed = { img, overlay, clone };

        const margin = Math.min(window.innerWidth, window.innerHeight) * 0.04;
        const scale = Math.max(1, Math.min(
            (window.innerWidth - 2 * margin) / rect.width,
            (window.innerHeight - 2 * margin) / rect.height
        ));
        const dx = window.innerWidth / 2 - (rect.left + rect.width / 2);
        const dy = window.innerHeight / 2 - (rect.top + rect.height / 2);

        // Read layout once so the browser starts the transition from the
        // image's position on the slide, not from the final position.
        clone.getBoundingClientRect();
        overlay.classList.add('open');
        clone.style.transform = `translate(${dx}px, ${dy}px) scale(${scale})`;
    }

    _closeImageZoom(immediate = false) {
        if (!this.zoomed) return;
        const { img, overlay, clone } = this.zoomed;
        this.zoomed = null;

        let timer;
        const remove = () => {
            clearTimeout(timer);
            overlay.remove();
            clone.remove();
            img.classList.remove('colloquium-zoom-source');
        };
        if (immediate) {
            remove();
            return;
        }
        overlay.classList.remove('open');
        clone.style.transform = '';
        clone.addEventListener('transitionend', remove, { once: true });
        // transitionend does not fire if there is no transition (reduced motion)
        // or if it is interrupted.
        timer = setTimeout(remove, 400);
    }

    _bindTouch() {
        let startX = 0;
        let startY = 0;

        document.addEventListener('touchstart', (e) => {
            startX = e.touches[0].clientX;
            startY = e.touches[0].clientY;
        }, { passive: true });

        document.addEventListener('touchend', (e) => {
            if (this.zoomed) return;
            const dx = e.changedTouches[0].clientX - startX;
            const dy = e.changedTouches[0].clientY - startY;

            // Only trigger on horizontal swipes (more horizontal than vertical, min 50px)
            if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 50) {
                if (dx < 0) {
                    this.next();
                } else {
                    this.prev();
                }
            }
        }, { passive: true });
    }

    _bindHashChange() {
        window.addEventListener('hashchange', () => {
            const hash = parseInt(location.hash.replace('#', ''), 10);
            if (hash >= 1 && hash <= this.totalSlides && hash - 1 !== this.currentIndex) {
                this.goTo(hash - 1);
            }
        });
    }

    _toggleFullscreen() {
        if (document.fullscreenElement) {
            document.exitFullscreen();
        } else {
            document.documentElement.requestFullscreen().catch(() => {});
        }
    }

    // --- Copy slide as PNG (on-demand client-side render) ---

    _slidePngFilename() {
        const controls = document.querySelector('.colloquium-controls');
        const defaultPdf = controls && controls.getAttribute('data-pdf-default');
        const stem = defaultPdf
            ? defaultPdf.replace(/\.pdf$/i, '')
            : ((location.pathname.split('/').pop() || '').replace(/\.html?$/i, '') || 'slide');
        return `${stem}-slide-${this.currentIndex + 1}.png`;
    }

    _downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async _copyCurrentSlidePng() {
        if (this._copyingSlidePng) return;
        this._copyingSlidePng = true;
        const btn = this.copySlideBtn;
        if (btn) btn.setAttribute('aria-busy', 'true');

        let renderError = null;
        const blobPromise = this._renderCurrentSlidePng().catch((err) => {
            renderError = err;
            throw err;
        });

        try {
            const canWriteImage = Boolean(
                navigator.clipboard &&
                typeof navigator.clipboard.write === 'function' &&
                typeof ClipboardItem !== 'undefined'
            );
            if (canWriteImage) {
                // Pass the Promise directly to ClipboardItem synchronously inside
                // the click handler so Safari preserves the user-gesture token.
                try {
                    await navigator.clipboard.write([
                        new ClipboardItem({ 'image/png': blobPromise })
                    ]);
                    this._showToast('Copied slide PNG');
                    return;
                } catch (_) {
                    if (renderError) throw renderError;
                    const blob = await blobPromise;
                    try {
                        await navigator.clipboard.write([
                            new ClipboardItem({ 'image/png': blob })
                        ]);
                        this._showToast('Copied slide PNG');
                        return;
                    } catch (_) {
                        const filename = this._slidePngFilename();
                        this._downloadBlob(blob, filename);
                        this._showToast('Downloaded ' + filename);
                        return;
                    }
                }
            }
            const blob = await blobPromise;
            const filename = this._slidePngFilename();
            this._downloadBlob(blob, filename);
            this._showToast('Downloaded ' + filename);
        } catch (err) {
            console.error('Colloquium: failed to copy slide PNG', err);
            const hint = location.protocol === 'file:'
                ? ' — local images require http(s)'
                : '';
            this._showToast('Could not copy slide PNG' + hint);
        } finally {
            this._copyingSlidePng = false;
            if (btn) btn.removeAttribute('aria-busy');
        }
    }

    async _renderCurrentSlidePng(scale = 2) {
        const slide = this.slides[this.currentIndex];
        if (!slide) throw new Error('No active slide');

        if (document.fonts && document.fonts.ready) {
            try {
                await document.fonts.ready;
            } catch (_) {}
        }

        const clone = slide.cloneNode(true);
        clone.classList.add('active');
        clone.querySelectorAll('.colloquium-overflow-warn').forEach(el => el.remove());

        // Inline <img> sources BEFORE replacing <canvas> elements so the
        // original and cloned <img> lists stay 1:1 aligned.
        const origImgs = Array.from(slide.querySelectorAll('img'));
        const cloneImgs = Array.from(clone.querySelectorAll('img'));
        await Promise.all(origImgs.map(async (origImg, idx) => {
            const cloneImg = cloneImgs[idx];
            if (!cloneImg) return;
            if (origImg.classList.contains('colloquium-chart-print')) return;
            const src = origImg.currentSrc || origImg.getAttribute('src') || '';
            if (!src || src.startsWith('data:')) return;
            const dataUrl = await this._imageToDataUrl(src, origImg);
            if (dataUrl) {
                cloneImg.setAttribute('src', dataUrl);
                cloneImg.removeAttribute('srcset');
            }
        }));

        // Inline any <image> inside inline <svg>
        const svgImages = Array.from(clone.querySelectorAll('svg image'));
        await Promise.all(svgImages.map(async (svgImg) => {
            const href = svgImg.getAttribute('href') ||
                svgImg.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
            if (!href || href.startsWith('data:')) return;
            const dataUrl = await this._imageToDataUrl(href, null);
            if (dataUrl) {
                svgImg.setAttribute('href', dataUrl);
                if (svgImg.hasAttributeNS('http://www.w3.org/1999/xlink', 'href')) {
                    svgImg.setAttributeNS('http://www.w3.org/1999/xlink', 'href', dataUrl);
                }
            }
        }));

        // Replace live <canvas> elements (e.g. Chart.js) with PNG snapshots
        const origCanvases = Array.from(slide.querySelectorAll('canvas'));
        const cloneCanvases = Array.from(clone.querySelectorAll('canvas'));
        origCanvases.forEach((origCanvas, idx) => {
            const cloneCanvas = cloneCanvases[idx];
            if (!cloneCanvas) return;
            try {
                const img = document.createElement('img');
                img.src = origCanvas.toDataURL('image/png');
                img.className = cloneCanvas.className;
                img.style.cssText = cloneCanvas.style.cssText;
                if (!img.style.width && origCanvas.offsetWidth) {
                    img.style.width = origCanvas.offsetWidth + 'px';
                }
                if (!img.style.height && origCanvas.offsetHeight) {
                    img.style.height = origCanvas.offsetHeight + 'px';
                }
                cloneCanvas.replaceWith(img);
            } catch (_) {}
        });

        // Inline non-data url(...) references in inline styles
        const styledEls = [clone, ...clone.querySelectorAll('[style*="url("]')];
        await Promise.all(styledEls.map(async (el) => {
            const styleAttr = el.getAttribute('style');
            if (!styleAttr || !styleAttr.includes('url(')) return;
            const inlined = await this._inlineCssUrls(styleAttr, document.baseURI);
            el.setAttribute('style', inlined);
        }));

        const cssText = await this._collectSlideExportCss(clone);

        const xhtmlNs = 'http://www.w3.org/1999/xhtml';
        const htmlEl = document.createElementNS(xhtmlNs, 'html');
        const bodyEl = document.createElementNS(xhtmlNs, 'body');
        bodyEl.className = document.body.className
            .replace(/\bcolloquium-capture\b/g, '')
            .trim();
        const deckEl = document.createElementNS(xhtmlNs, 'div');
        deckEl.className = 'colloquium-deck';
        deckEl.appendChild(clone);
        bodyEl.appendChild(deckEl);
        htmlEl.appendChild(bodyEl);

        const xhtml = new XMLSerializer().serializeToString(htmlEl);
        const safeCss = cssText.replace(/\]\]>/g, ']]]]><![CDATA[>');
        const svg =
            `<svg xmlns="http://www.w3.org/2000/svg" width="${this.width}" height="${this.height}" viewBox="0 0 ${this.width} ${this.height}">` +
            `<style><![CDATA[${safeCss}]]></style>` +
            `<foreignObject x="0" y="0" width="${this.width}" height="${this.height}">${xhtml}</foreignObject>` +
            `</svg>`;

        const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        const img = await this._loadImage(svgUrl);

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(this.width * scale);
        canvas.height = Math.round(this.height * scale);
        const ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, this.width, this.height);

        // Safari/WebKit sometimes paints embedded data-URI fonts and images
        // inside <foreignObject> asynchronously after the first drawImage.
        const isWebKit = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
        if (isWebKit) {
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            ctx.clearRect(0, 0, this.width, this.height);
            ctx.drawImage(img, 0, 0, this.width, this.height);
        }

        return await new Promise((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (blob) resolve(blob);
                else reject(new Error('Canvas toBlob returned null'));
            }, 'image/png');
        });
    }

    _loadImage(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
                if (typeof img.decode === 'function') {
                    img.decode().then(() => resolve(img), () => resolve(img));
                } else {
                    resolve(img);
                }
            };
            img.onerror = () => reject(new Error('Failed to load rendered slide SVG'));
            img.src = src;
        });
    }

    _blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
            reader.readAsDataURL(blob);
        });
    }

    async _fetchAsDataUrl(resolvedUrl) {
        if (this._assetDataUrlCache.has(resolvedUrl)) {
            return this._assetDataUrlCache.get(resolvedUrl);
        }
        const promise = (async () => {
            const res = await fetch(resolvedUrl);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const blob = await res.blob();
            return await this._blobToDataUrl(blob);
        })();
        this._assetDataUrlCache.set(resolvedUrl, promise);
        try {
            return await promise;
        } catch (err) {
            this._assetDataUrlCache.delete(resolvedUrl);
            throw err;
        }
    }

    async _imageToDataUrl(url, origImg) {
        if (!url || url.startsWith('data:')) return url;
        let resolved;
        try {
            resolved = new URL(url, document.baseURI).href;
        } catch (_) {
            return null;
        }
        try {
            return await this._fetchAsDataUrl(resolved);
        } catch (fetchErr) {
            if (origImg && origImg.complete && origImg.naturalWidth > 0) {
                try {
                    const c = document.createElement('canvas');
                    c.width = origImg.naturalWidth;
                    c.height = origImg.naturalHeight;
                    c.getContext('2d').drawImage(origImg, 0, 0);
                    const dataUrl = c.toDataURL('image/png');
                    this._assetDataUrlCache.set(resolved, Promise.resolve(dataUrl));
                    return dataUrl;
                } catch (_) {}
            }
            if (resolved.startsWith('file:')) {
                throw fetchErr;
            }
            console.warn('Colloquium: skipping cross-origin image during PNG copy:', resolved);
            return null;
        }
    }

    async _collectSlideExportCss(clone) {
        const parts = [];
        const hasMath = Boolean(clone.querySelector('.katex'));
        const hasCode = Boolean(clone.querySelector('.hljs, pre code'));

        // Codepoints present on the slide so Google Fonts subsets not used on
        // this slide (e.g. Cyrillic/Vietnamese) are skipped.
        const codePoints = new Set();
        const text = clone.textContent || '';
        for (const ch of text) {
            codePoints.add(ch.codePointAt(0));
        }

        // 1. External stylesheets (Google Fonts, KaTeX, highlight.js)
        const links = Array.from(document.head.querySelectorAll('link[rel="stylesheet"][href]'));
        const externalCss = await Promise.all(links.map(async (link) => {
            const href = link.href;
            if (!href) return '';
            if (/katex/i.test(href) && !hasMath) return '';
            if (/highlightjs|hljs/i.test(href) && !hasCode) return '';
            try {
                let css = await this._fetchStylesheetText(href);
                css = this._filterFontFacesByCodePoints(css, codePoints);
                css = this._preferWoff2FontSources(css);
                return await this._inlineCssUrls(css, href);
            } catch (_) {
                return '';
            }
        }));
        externalCss.forEach(c => { if (c) parts.push(c); });

        // 2. Inline <style> blocks (theme CSS, font overrides, custom CSS)
        const styles = Array.from(document.head.querySelectorAll('style'));
        const inlineCss = await Promise.all(styles.map(async (styleEl) => {
            const raw = styleEl.textContent || '';
            if (!raw.trim()) return '';
            if (!raw.includes('url(')) return raw;
            return await this._inlineCssUrls(raw, document.baseURI);
        }));
        inlineCss.forEach(c => { if (c) parts.push(c); });

        // 3. Export layout overrides so the cloned slide renders unscaled at 1280x720
        parts.push(`
html, body {
    margin: 0 !important;
    padding: 0 !important;
    width: ${this.width}px !important;
    height: ${this.height}px !important;
    overflow: hidden !important;
    background: transparent !important;
}
.colloquium-deck {
    position: relative !important;
    top: 0 !important;
    left: 0 !important;
    transform: none !important;
    width: ${this.width}px !important;
    height: ${this.height}px !important;
    overflow: hidden !important;
}
.colloquium-iframe {
    display: none !important;
}
.colloquium-iframe-print-snapshot {
    display: block !important;
    width: 100%;
    height: auto;
    border: 1px solid var(--colloquium-border);
    border-radius: 6px;
}
.colloquium-iframe-print-snapshot + .colloquium-iframe-print-fallback {
    display: none !important;
}
.colloquium-iframe-print-fallback {
    display: flex !important;
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    width: 100%;
    padding: 1em 1.25em;
    border: 2px solid var(--colloquium-border);
    border-left: 8px solid var(--colloquium-accent);
    border-radius: 10px;
    background: var(--colloquium-bg);
    text-align: left;
}
`);
        return parts.join('\n');
    }

    async _fetchStylesheetText(href) {
        if (this._stylesheetCache.has(href)) {
            return this._stylesheetCache.get(href);
        }
        const promise = fetch(href).then((res) => {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.text();
        });
        this._stylesheetCache.set(href, promise);
        try {
            return await promise;
        } catch (err) {
            this._stylesheetCache.delete(href);
            throw err;
        }
    }

    _filterFontFacesByCodePoints(css, codePoints) {
        if (!codePoints.size || !css.includes('unicode-range')) return css;
        return css.replace(/@font-face\s*\{[^}]*\}/gi, (block) => {
            const match = block.match(/unicode-range\s*:\s*([^;]+);?/i);
            if (!match) return block;
            return this._unicodeRangeMatches(match[1], codePoints) ? block : '';
        });
    }

    _unicodeRangeMatches(rangeStr, codePoints) {
        const ranges = rangeStr.split(',');
        for (const raw of ranges) {
            const token = raw.trim().toUpperCase();
            if (!token.startsWith('U+')) continue;
            const body = token.slice(2);
            let start, end;
            if (body.includes('-')) {
                const [a, b] = body.split('-');
                start = parseInt(a, 16);
                end = parseInt(b, 16);
            } else if (body.includes('?')) {
                start = parseInt(body.replace(/\?/g, '0'), 16);
                end = parseInt(body.replace(/\?/g, 'F'), 16);
            } else {
                start = end = parseInt(body, 16);
            }
            if (Number.isNaN(start) || Number.isNaN(end)) continue;
            for (const cp of codePoints) {
                if (cp >= start && cp <= end) return true;
            }
        }
        return false;
    }

    _preferWoff2FontSources(css) {
        // When an @font-face src lists woff2 alongside woff/ttf fallbacks
        // (e.g. KaTeX), keep only the woff2 source to avoid triple-fetching.
        return css.replace(/src\s*:\s*([^;{}]+);/gi, (full, value) => {
            if (!/woff2/i.test(value)) return full;
            const woff2 = value.match(/url\([^)]+\)\s*format\(\s*["']?woff2["']?\s*\)/i);
            return woff2 ? `src: ${woff2[0]};` : full;
        });
    }

    async _inlineCssUrls(css, baseUrl) {
        const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/g;
        const matches = [];
        let m;
        while ((m = urlRe.exec(css)) !== null) {
            const rawUrl = m[1] || m[2] || m[3] || '';
            if (!rawUrl || rawUrl.startsWith('data:') || rawUrl.startsWith('#')) continue;
            matches.push({ full: m[0], rawUrl });
        }
        if (matches.length === 0) return css;

        const uniqueUrls = Array.from(new Set(matches.map(item => item.rawUrl)));
        const resolvedMap = new Map();
        await Promise.all(uniqueUrls.map(async (rawUrl) => {
            try {
                const resolved = new URL(rawUrl, baseUrl).href;
                const dataUrl = await this._fetchAsDataUrl(resolved);
                resolvedMap.set(rawUrl, dataUrl);
            } catch (_) {
                // Keep original URL if fetch fails
            }
        }));

        return css.replace(urlRe, (full, d, s, u) => {
            const rawUrl = d || s || u || '';
            const dataUrl = resolvedMap.get(rawUrl);
            return dataUrl ? `url("${dataUrl}")` : full;
        });
    }

    // --- Copy slide as markdown ---

    _decodeMarkdown(b64) {
        // base64 (UTF-8) → string, so unicode math/symbols round-trip cleanly.
        const binary = atob(b64);
        const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
        return new TextDecoder().decode(bytes);
    }

    _copyCurrentSlideMarkdown() {
        const slide = this.slides[this.currentIndex];
        const encoded = slide && slide.getAttribute('data-colloquium-md');
        if (!encoded) {
            this._showToast('No markdown source for this slide');
            return;
        }
        let markdown;
        try {
            markdown = this._decodeMarkdown(encoded);
        } catch (_) {
            this._showToast('Could not read slide markdown');
            return;
        }
        const done = () => this._showToast('Copied slide markdown');
        const fail = () => this._showToast('Copy failed — clipboard blocked');
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(markdown).then(done, () => {
                if (!this._copyViaTextarea(markdown)) fail();
                else done();
            });
        } else if (this._copyViaTextarea(markdown)) {
            done();
        } else {
            fail();
        }
    }

    _copyViaTextarea(text) {
        // Fallback for insecure contexts (file://, plain http) where the async
        // Clipboard API is unavailable.
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } catch (_) {
            ok = false;
        }
        document.body.removeChild(ta);
        return ok;
    }

    _showToast(message) {
        if (!this._toast) {
            this._toast = document.createElement('div');
            this._toast.className = 'colloquium-toast';
            document.body.appendChild(this._toast);
        }
        this._toast.textContent = message;
        this._toast.classList.add('visible');
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => {
            this._toast.classList.remove('visible');
        }, 1500);
    }
}

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    window.colloquium = new ColloquiumPresentation();
});
