/* ============================================================
   LSC CREATIVE — PRODUCTION SCRIPT (Rebuild 2026-06)
   Live modules only — dead engines from V3 removed.
   1. Global Camera HUD — live timecode
   2. Cinematic focus meter (desktop pointer)
   3. Navbar state + entrance reveals + smooth anchor scroll
   4. Mobile navigation drawer
   5. About modal + fractal glass turbulence
   6. Video modal (works cards)
   7. Intake form modal
   8. Works section — hover background preview (desktop)
   9. Process section — reveal + hover display panel
   ============================================================ */

/* ── 0. INK-GRID PRELOADER — L → S → C morph + fade on load ── */
(function () {
    var stage = document.getElementById('lscPreStage');
    var mask  = document.getElementById('cinematicLoader');
    if (!stage || !mask) return;

    /* 5×7 letter bitmaps (1 = active dark square) */
    /* bold 6x7 glyphs, 2-cell-thick strokes, fully orthogonally connected
       so the goo filter fuses each stroke into one continuous ink shape */
    var LETTERS = {
        L: ["110000", "110000", "110000", "110000", "110000", "111111", "111111"],
        S: ["111111", "110000", "110000", "111111", "000011", "000011", "111111"],
        C: ["111111", "110000", "110000", "110000", "110000", "110000", "111111"]
    };
    var SEQUENCE = ["L", "S", "C"];
    var COLS = 6, ROWS = 7;

    function cellsOf(map) {
        var out = [];
        for (var r = 0; r < ROWS; r++)
            for (var c = 0; c < COLS; c++)
                if (map[r][c] === "1") out.push({ c: c, r: r });
        return out;
    }
    var LAYOUTS = SEQUENCE.map(function (k) { return cellsOf(LETTERS[k]); });
    var POOL = Math.max.apply(null, LAYOUTS.map(function (l) { return l.length; }));

    var css     = getComputedStyle(mask);
    /* --pre-cell is a clamp() expression, so parseFloat() can't read it —
       derive the resolved cell size from the stage's rendered width. */
    var cell    = stage.getBoundingClientRect().width / COLS;
    var stagger = parseFloat(css.getPropertyValue('--pre-stagger')) || 18;
    var morph   = parseFloat(css.getPropertyValue('--pre-morph'))   || 900;
    var HOLD    = 600;   /* ms each letter holds before morphing (3s total) */

    /* keep cell size correct across orientation / resize changes */
    window.addEventListener('resize', function () {
        cell = stage.getBoundingClientRect().width / COLS;
        render(prevLayout, prevMap);
    });

    /* build the square pool once */
    var squares = [];
    for (var i = 0; i < POOL; i++) {
        var el = document.createElement('div');
        el.className = 'lsc-pre__cell';
        stage.appendChild(el);
        squares.push(el);
    }

    /* greedy nearest-neighbour: each square flows to the closest target
       in the next layout, so transitions slide rather than hard-cut */
    function assign(prev, next) {
        var used = new Array(next.length);
        return prev.map(function (p) {
            var best = -1, bestD = Infinity;
            for (var j = 0; j < next.length; j++) {
                if (used[j]) continue;
                var dx = p.c - next[j].c, dy = p.r - next[j].r, d = dx * dx + dy * dy;
                if (d < bestD) { bestD = d; best = j; }
            }
            if (best >= 0) used[best] = true;
            return best;
        });
    }

    /* current on-screen cell of each pool square (parked at centre if idle) */
    function poolCells(layout, map) {
        return squares.map(function (_, i) {
            var t = map ? map[i] : i;
            return (t != null && t >= 0 && layout[t]) ? layout[t] : { c: 2, r: 3 };
        });
    }

    function render(layout, map) {
        for (var i = 0; i < POOL; i++) {
            var s = squares[i];
            var target = map ? map[i] : i;
            var t = (target != null && target >= 0) ? layout[target] : null;
            s.style.transitionDelay = (i * stagger) + 'ms';
            if (t) {
                s.style.setProperty('--x', (t.c * cell) + 'px');
                s.style.setProperty('--y', (t.r * cell) + 'px');
                s.style.setProperty('--s', 1);
                s.style.opacity = 1;
            } else {
                s.style.setProperty('--s', 0);   /* dissolve into the lane */
                s.style.opacity = 0;
            }
        }
    }

    /* Play L -> S -> C once, holding each letter. C then stays on screen
       until the page is ready, so the full sequence ALWAYS plays through
       and the fade always begins from the final letter. */
    var prevLayout = LAYOUTS[0], prevMap = null;
    render(LAYOUTS[0], null);                       /* L visible immediately */

    for (var k = 1; k < LAYOUTS.length; k++) {
        (function (idx) {
            setTimeout(function () {
                var layout = LAYOUTS[idx];
                var map = assign(poolCells(prevLayout, prevMap), layout);
                render(layout, map);
                prevLayout = layout; prevMap = map;
            }, idx * (HOLD + morph));
        })(k);
    }
    /* time at which the last letter (C) has rendered and finished its hold */
    var SEQ_END = (LAYOUTS.length - 1) * (HOLD + morph) + HOLD;

    /* secondary progress bar — creeps while loading, snaps to 100% on dismiss */
    var bar = document.getElementById('lscPreBar');
    var pct = 0;
    var creep = setInterval(function () {
        pct = Math.min(pct + Math.random() * 6, 92);
        if (bar) bar.style.width = pct + '%';
    }, 260);

    var loaded = false, seqDone = false, done = false;
    function dismiss() {
        if (done) return; done = true;
        clearInterval(creep);
        if (bar) bar.style.width = '100%';
        setTimeout(exit, 320);
    }
    /* Exit: the final C burns away into the hero (js/three/loader.js ->
       burn-wipe.js). It never waits: if the burn isn't ready (still loading,
       no WebGL, ?fx=off, reduced motion), this is the plain fade as before. */
    function exit() {
        var fx = window.lscFx && window.lscFx.wipe;
        var burnt = false;
        var burning = fx && fx.burnAway && fx.burnAway(mask, stage, function () {
            burnt = true;
            mask.classList.add('fx-burnt', 'is-loaded');   /* already burnt through: no fade */
        });
        if (!burning) { mask.classList.add('is-loaded'); return; }
        /* Backup: if the burn hasn't ended a second after it should have (its
           frames stopped), end it now. A hidden tab pauses the burn's frames,
           so the wait only counts while the page is visible. */
        var v = getComputedStyle(document.documentElement).getPropertyValue('--fx-dur-wipe-intro').trim();
        var dur = (/ms$/.test(v) ? parseFloat(v) : parseFloat(v) * 1000) || 900;
        var shownAt = performance.now();
        function onShow() { if (!document.hidden) shownAt = performance.now(); }
        document.addEventListener('visibilitychange', onShow);
        (function backup() {
            setTimeout(function () {
                if (burnt) { document.removeEventListener('visibilitychange', onShow); return; }
                if (document.hidden || performance.now() - shownAt < dur + 1000) { backup(); return; }
                document.removeEventListener('visibilitychange', onShow);
                if (fx.abort) fx.abort();                  /* calls the callback above */
                if (!burnt) mask.classList.add('fx-burnt', 'is-loaded');
            }, dur + 1000);
        })();
    }
    function maybeDismiss() { if (loaded && seqDone) dismiss(); }

    setTimeout(function () { seqDone = true; maybeDismiss(); }, SEQ_END);

    function onReady() { loaded = true; maybeDismiss(); }
    if (document.readyState === 'complete') onReady();
    else window.addEventListener('load', onReady);

    /* safety net: never trap the user if 'load' stalls past the sequence */
    setTimeout(function () { seqDone = true; loaded = true; dismiss(); }, 12000);
})();

/* ── 1. GLOBAL CAMERA HUD — LIVE TIMECODE (24fps simulation) ── */
(function () {
    var el = document.getElementById('live-timecode');
    if (!el) return;
    function tick() {
        var now = new Date();
        var pad = function (n) { return String(n).padStart(2, '0'); };
        el.textContent = pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' +
                         pad(now.getSeconds()) + ':' + pad(Math.floor(now.getMilliseconds() / 40));
        requestAnimationFrame(tick);
    }
    tick();
})();

/* ── 2. CINEMATIC FOCUS METER — pointer-follow (desktop) ── */
(function () {
    var focusMeter = document.getElementById('focusMeter');
    if (!focusMeter) return;
    var mouseX = window.innerWidth / 2, mouseY = window.innerHeight / 2;
    var meterX = mouseX, meterY = mouseY;
    window.addEventListener('mousemove', function (e) {
        mouseX = e.clientX;
        mouseY = e.clientY;
    });
    (function animate() {
        meterX += (mouseX - meterX) * 0.08;
        meterY += (mouseY - meterY) * 0.08;
        focusMeter.style.transform = 'translate(' + meterX + 'px,' + meterY + 'px) translate(-50%,-50%)';
        requestAnimationFrame(animate);
    })();

    // Read-only view of the meter's eased point (viewport px), for the hero
    // lens (js/three/hero-lens.js) to follow. Nothing outside writes to it.
    window.lscFocus = Object.freeze({
        get x() { return meterX; },
        get y() { return meterY; }
    });
})();

/* ── 3. NAVBAR STATE + ENTRANCE REVEALS + SMOOTH ANCHORS ── */
(function () {
    var header = document.querySelector('.navbar');
    function headerState() {
        if (!header) return;
        header.classList.toggle('scrolled', window.scrollY > 20);
    }
    headerState();
    window.addEventListener('scroll', headerState, { passive: true });

    var revealEls = document.querySelectorAll('.animate-entrance');
    if ('IntersectionObserver' in window) {
        var obs = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) {
                    entry.target.classList.add('visible');
                    obs.unobserve(entry.target);
                }
            });
        }, { threshold: 0.2 });
        revealEls.forEach(function (el) { obs.observe(el); });
    } else {
        revealEls.forEach(function (el) { el.classList.add('visible'); });
    }

    document.querySelectorAll('a[href^="#"]').forEach(function (anchor) {
        anchor.addEventListener('click', function (e) {
            var targetId = anchor.getAttribute('href');
            if (targetId.length > 1 && document.querySelector(targetId)) {
                e.preventDefault();
                document.querySelector(targetId).scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        });
    });
})();

/* ── 4. MOBILE NAVIGATION DRAWER ── */
(function () {
    var toggle   = document.getElementById('mobileMenuToggle');
    var navLinks = document.querySelector('.nav-links.absolute-nav');
    if (!toggle || !navLinks) return;
    function alignMenu() {
        var rect = toggle.getBoundingClientRect();
        navLinks.style.right = (window.innerWidth - rect.right) + 'px';
    }
    function openMenu() {
        alignMenu();
        navLinks.classList.add('is-active');
        toggle.setAttribute('aria-expanded', 'true');
    }
    function closeMenu() {
        navLinks.classList.remove('is-active');
        toggle.setAttribute('aria-expanded', 'false');
    }
    toggle.addEventListener('click', function (e) {
        e.stopPropagation();
        navLinks.classList.contains('is-active') ? closeMenu() : openMenu();
    });
    navLinks.querySelectorAll('a').forEach(function (link) {
        link.addEventListener('click', function (e) {
            var href = link.getAttribute('href');
            if (link.id === 'aboutNavBtn') { closeMenu(); return; }
            if (href && href.startsWith('#') && href.length > 1) {
                e.preventDefault();
                closeMenu();
                setTimeout(function () {
                    var target = document.querySelector(href);
                    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }, 180);
            } else {
                closeMenu();
            }
        });
    });
    document.addEventListener('click', function (e) {
        if (!navLinks.contains(e.target) && e.target !== toggle) closeMenu();
    });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') closeMenu();
    });
})();

/* ── 5. ABOUT MODAL + FRACTAL GLASS TURBULENCE ── */
(function () {
    var overlay  = document.getElementById('aboutModal');
    var openBtn  = document.getElementById('aboutNavBtn');
    var closeBtn = document.getElementById('aboutCloseBtn');
    if (!overlay) return;
    function openModal()  { overlay.classList.add('is-open');    document.body.style.overflow = 'hidden'; }
    function closeModal() { overlay.classList.remove('is-open'); document.body.style.overflow = ''; }
    if (openBtn)  openBtn.addEventListener('click', function (e) { e.preventDefault(); openModal(); });
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeModal(); });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && overlay.classList.contains('is-open')) closeModal();
    });

    /* Animated feTurbulence — runs only while the modal is open */
    var turbulence = document.getElementById('fractalTurbulence');
    if (!turbulence) return;
    var rafId = null, t = 0;
    function tick() {
        t += 0.003;
        turbulence.setAttribute('baseFrequency',
            (0.009 + Math.sin(t * 0.55) * 0.004).toFixed(6) + ' ' +
            (0.013 + Math.cos(t * 0.85) * 0.006).toFixed(6));
        rafId = requestAnimationFrame(tick);
    }
    new MutationObserver(function () {
        if (overlay.classList.contains('is-open')) {
            if (!rafId) { t = 0; tick(); }
        } else if (rafId) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
    }).observe(overlay, { attributes: true, attributeFilter: ['class'] });
})();

/* ── 6. CINEMATIC VIDEO MODAL — works cards ── */
(function () {
    var videoModal  = document.getElementById('videoModal');
    var videoPlayer = document.getElementById('videoModalPlayer');
    var videoTitle  = document.getElementById('videoModalTitle');
    var closeBtn    = document.getElementById('videoModalCloseBtn');
    if (!videoModal || !videoPlayer) return;
    var hlsInstance = null;
    var openedFrom = null;      /* the tile the film was opened from */
    /* Burn wipe (js/three/loader.js -> js/three/burn-wipe.js): it only paints
       over the modal as it opens and closes; this section still owns the
       modal's classes, content and focus. Absent or unable to run (no WebGL,
       reduced motion, not loaded yet), the modal opens and closes as before. */
    function fxWipe() { return window.lscFx && window.lscFx.wipe; }
    function openVideoModal(slug, projectTitle, tile) {
        /* Already open (the page is clickable outside the burn while it opens):
           a second film would leave the first stream running. */
        if (videoModal.classList.contains('is-active')) return;
        hlsInstance = loadHlsVideo(videoPlayer, slug, null);
        var playPromise = videoPlayer.play();
        if (playPromise && playPromise.catch) playPromise.catch(function () {});
        if (videoTitle) videoTitle.textContent = projectTitle;
        openedFrom = tile || null;
        document.body.style.overflow = 'hidden';    /* before the wipe measures the tile */
        if (fxWipe()) fxWipe().open(videoModal, openedFrom);
        videoModal.classList.add('is-active');
    }
    function closeVideoModal() {
        if (fxWipe()) fxWipe().close(videoModal, openedFrom);
        videoModal.classList.remove('is-active');
        videoPlayer.pause();                        /* kill stream + audio instantly */
        if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
        videoPlayer.removeAttribute('src');
        videoPlayer.load();
        document.body.style.overflow = '';
    }
    function warmWipe() { if (fxWipe()) fxWipe().warm(); }
    document.querySelectorAll('.playable-tile').forEach(function (tile) {
        tile.addEventListener('pointerenter', warmWipe);
        tile.addEventListener('pointerdown', warmWipe);
        tile.addEventListener('focus', warmWipe);
        tile.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var slug = tile.getAttribute('data-video-slug');
            if (slug) openVideoModal(slug, tile.getAttribute('data-project-title') || 'Project Film', tile);
        });
    });
    if (closeBtn) closeBtn.addEventListener('click', closeVideoModal);
    videoModal.addEventListener('click', function (e) { if (e.target === videoModal) closeVideoModal(); });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && videoModal.classList.contains('is-active')) closeVideoModal();
    });
})();

/* ── 7. INTAKE FORM MODAL ── */
(function () {
    var formModal = document.getElementById('contactFormModal');
    var openBtn   = document.getElementById('contactEnquiryBtn');
    var navBtn    = document.getElementById('navEnquiryBtn');
    var closeBtn  = document.getElementById('contactFormCloseBtn');
    if (!formModal) return;
    function openModal()  { formModal.classList.add('is-active');    document.body.style.overflow = 'hidden'; }
    function closeModal() { formModal.classList.remove('is-active'); document.body.style.overflow = ''; }
    if (openBtn)  openBtn.addEventListener('click', function (e) { e.preventDefault(); openModal(); });
    if (navBtn)   navBtn.addEventListener('click', function (e) { e.preventDefault(); openModal(); });
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    formModal.addEventListener('click', function (e) { if (e.target === formModal) closeModal(); });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && formModal.classList.contains('is-active')) closeModal();
    });
})();

/* ── 8. WORKS — HOVER → FULL-SECTION MUTED VIDEO PREVIEW (desktop) ── */
(function () {
    var section  = document.getElementById('portfolio');
    var bgVideo  = document.getElementById('works-bg-video');
    var bgPlayer = document.getElementById('works-bg-player');
    if (!section || !bgVideo || !bgPlayer) return;
    var grid  = section.querySelector('.works-grid');
    var cards = section.querySelectorAll('.works-card');
    if (!grid || !cards.length) return;
    var activeSlug = null, leaveTimer = null, hlsInstance = null;
    function stopVideo() {
        if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
        bgPlayer.removeAttribute('src');
        bgPlayer.load();
        activeSlug = null;
    }
    function loadVideo(slug) {
        if (slug === activeSlug) return;
        if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
        activeSlug = slug;
        hlsInstance = loadHlsVideo(bgPlayer, slug, stopVideo);
        var playPromise = bgPlayer.play();
        if (playPromise && playPromise.catch) playPromise.catch(function () {});
    }
    function onEnter() {
        if (!document.body.classList.contains('is-mouse')) return;   /* touch: tap plays modal, no bg preview */
        clearTimeout(leaveTimer);
        var slug = this.dataset.videoSlug;
        if (slug) loadVideo(slug);
        bgVideo.style.opacity = '1';
        grid.classList.add('has-hover');
        document.body.classList.add('works-hovered');
        cards.forEach(function (c) { c.classList.remove('is-hovered'); });
        this.classList.add('is-hovered');
    }
    function onLeave() {
        if (!document.body.classList.contains('is-mouse')) return;
        leaveTimer = setTimeout(function () {
            grid.classList.remove('has-hover');
            document.body.classList.remove('works-hovered');
            bgVideo.style.opacity = '0';
            cards.forEach(function (c) { c.classList.remove('is-hovered'); });
            setTimeout(function () {
                if (!grid.classList.contains('has-hover')) stopVideo();
            }, 600);   /* clear src after fade completes */
        }, 80);        /* grace period — next card's mouseenter cancels */
    }
    cards.forEach(function (card) {
        card.addEventListener('mouseenter', onEnter);
        card.addEventListener('mouseleave', onLeave);
    });
})();

/* ── 9. PROCESS — SCROLL REVEAL + HOVER DISPLAY PANEL ── */
(function () {
    var els = document.querySelectorAll('.proc-reveal');
    if (els.length && 'IntersectionObserver' in window) {
        var observer = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) {
                    entry.target.classList.add('in-view');
                    entry.target.classList.remove('past-view');
                } else if (entry.boundingClientRect.bottom < 0) {
                    entry.target.classList.remove('in-view');
                    entry.target.classList.add('past-view');
                } else {
                    entry.target.classList.remove('in-view', 'past-view');
                }
            });
        }, { threshold: 0.15 });
        els.forEach(function (el) { observer.observe(el); });
    } else {
        els.forEach(function (el) { el.classList.add('in-view'); });
    }

    var section      = document.querySelector('.lsc-process-section');
    var displayTitle = section && section.querySelector('.process-display-title');
    var displayBody  = section && section.querySelector('.process-display-body');
    var processLeft  = section && section.querySelector('.process-left');
    if (!section || !displayTitle || !displayBody || !processLeft) return;
    var cards = Array.prototype.slice.call(section.querySelectorAll('.process-card'));
    var nodes = Array.prototype.slice.call(section.querySelectorAll('.process-timeline-node'));
    function activate(card) {
        cards.forEach(function (c) { c.classList.remove('is-hovered'); });
        card.classList.add('is-hovered');
        displayTitle.textContent = card.getAttribute('data-process-title');
        displayBody.textContent  = card.getAttribute('data-process-body');
        section.classList.add('has-open');
        var idx = cards.indexOf(card);
        nodes.forEach(function (n, i) { n.classList.toggle('is-active', i === idx); });
    }
    function clearAll() {
        cards.forEach(function (c) { c.classList.remove('is-hovered'); });
        nodes.forEach(function (n) { n.classList.remove('is-active'); });
        section.classList.remove('has-open');
        displayTitle.textContent = '';
        displayBody.textContent  = '';
    }
    cards.forEach(function (card) {
        card.addEventListener('mouseenter', function () { activate(card); });
        card.addEventListener('touchstart', function (e) {
            e.preventDefault();
            card.classList.contains('is-hovered') ? clearAll() : activate(card);
        }, { passive: false });
    });
    processLeft.addEventListener('mouseleave', clearAll);
})();

/* ============================================================
   SERVICES — gooey "joint" dropdown disciplines
   Hover reveals on mouse devices; tap/click pins on touch.
   Keeps blurred shape heights in sync with the content boxes
   so the metaball merge tracks the panel as it expands.
   ============================================================ */
(function () {
    var section = document.getElementById('services');
    if (!section) return;
    var items = Array.prototype.slice.call(section.querySelectorAll('.svc-dd'));
    if (!items.length) return;

    function sync() {
        items.forEach(function (dd) {
            var joint = dd.querySelector('.lsc-joint');
            if (!joint) return;
            var tShape = joint.querySelector('.j-trigger-shape');
            var tBox   = joint.querySelector('.j-trigger-box');
            if (tShape && tBox) tShape.style.height = tBox.offsetHeight + 'px';
            var pShape = joint.querySelector('.j-panel-shape');
            var pBox   = joint.querySelector('.j-panel-box');
            if (pShape && pBox) {
                pShape.style.height = (dd.getAttribute('data-open') === 'true')
                    ? pBox.offsetHeight + 'px' : '0px';
            }
            joint.classList.add('joint-ready');
        });
    }

    function setOpen(dd, open) {
        dd.setAttribute('data-open', open ? 'true' : 'false');
        var btn = dd.querySelector('.dd-trigger');
        if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        // Let the CSS transition run, then re-measure a couple of times.
        sync();
        window.requestAnimationFrame(sync);
        window.setTimeout(sync, 220);
    }

    // Reads body.is-mouse live on each event rather than caching a device
    // snapshot at load, so hybrid devices (trackpad/mouse attached or
    // detached mid-session) never get stuck with stale hover behaviour.
    items.forEach(function (dd) {
        var btn = dd.querySelector('.dd-trigger');
        if (!btn) return;
        dd.addEventListener('mouseenter', function () {
            if (!document.body.classList.contains('is-mouse')) return;
            setOpen(dd, true);
        });
        dd.addEventListener('mouseleave', function () {
            if (!document.body.classList.contains('is-mouse')) return;
            setOpen(dd, false);
        });
        btn.addEventListener('focus', function () { setOpen(dd, true); });
        btn.addEventListener('blur',  function () { setOpen(dd, false); });
        // Click still toggles (touch tap, keyboard, trackpad) without fighting hover.
        btn.addEventListener('click', function () {
            setOpen(dd, dd.getAttribute('data-open') !== 'true');
        });
    });

    window.addEventListener('resize', sync);
    window.requestAnimationFrame(sync);
    window.setTimeout(sync, 300);
})();

/* ── 10. Hero showreel — hls.js-driven native <video> (replaces Bunny iframe) ── */
(function () {
    var video = document.getElementById('heroVideo');
    if (!video) return;

    var hlsInstance = null;
    function onError() {
        // NAS/tunnel unreachable — drop back to the poster instead of a black/broken box.
        if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
        video.removeAttribute('src');
        video.load();
    }
    whenHlsReady(function () {
        // The hero lens (js/three/hero-lens.js) needs a picture WebGL may read.
        // hls.js plays from a blob: URL, which always is; only native HLS
        // (older Safari/iOS) needs crossorigin, and only where the lens can run
        // (wider than 768px). Phones play without it, so the reel never
        // depends on the media host's CORS headers there.
        var nativeHls = !(typeof Hls !== 'undefined' && Hls.isSupported());
        if (nativeHls && !window.matchMedia('(max-width: 768px)').matches) {
            video.crossOrigin = 'anonymous';
        }
        hlsInstance = loadHlsVideo(video, 'hero', onError);
    });
})();

/* ── 11. Cinematic video strip — hls.js-driven native <video> (replaces Bunny iframe) ── */
(function () {
    var video = document.getElementById('cinematicStripVideo');
    if (!video) return;

    var hlsInstance = null;
    function onError() {
        // NAS/tunnel unreachable — drop back to the poster instead of a black/broken box.
        if (hlsInstance) { hlsInstance.destroy(); hlsInstance = null; }
        video.removeAttribute('src');
        video.load();
    }
    whenHlsReady(function () { hlsInstance = loadHlsVideo(video, 'cinematic-strip', onError); });
})();

/* ── 12. Header over a white section (phones) ──
   Services is the only white section at phone width (Process turns dark there).
   While it is under the header band (top 8% of the viewport), html gets
   lsc-header-on-light, which css/main.css uses to show the dark logo and menu bars. */
(function () {
    var light = document.getElementById('services');
    if (!light || !('IntersectionObserver' in window)) return;
    new IntersectionObserver(function (entries) {
        document.documentElement.classList.toggle('lsc-header-on-light', entries[0].isIntersecting);
    }, { rootMargin: '0px 0px -92% 0px' }).observe(light);
})();
