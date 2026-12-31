/*
 * Android Background Player - browser part.
 *
 * "Background" mode replaces the low-latency Web Audio playback (native 3LAS or
 * the OPUS plugin) with a regular <audio src> element, which Android browsers
 * can keep playing and expose in the system media controls. With the mode off,
 * the page behaves exactly as without this plugin.
 */
(() => {
    'use strict';

    const VERSION = '0.1.2';
    const STREAM_URL = 'android-background-player/live.mp3';
    const STORAGE_KEY = 'androidBackgroundPlayer.enabled';
    const BUTTON_ID = 'android-background-player-toggle';
    const TICK_MS = 2000;
    const STALL_MS = 12000;
    const MAX_LEAD_SECONDS = 6;
    const LEAD_COOLDOWN_MS = 30000;
    // A pause keeps the element, and with it the Android controls, for this long.
    const PAUSE_RELEASE_MS = 10 * 60 * 1000;
    const RESUME_LIVE_AFTER_MS = 1000;
    const MAX_RETRIES = 8;
    const MAX_FIRST_RETRIES = 2;
    const MAX_TEXT = 120;
    const MAX_LOG = 300;
    // Artwork size that Chrome for Android asks for.
    const ARTWORK_SIZE = 512;
    // After retuning, the page may still show the previous logo while the new one loads.
    const STALE_LOGO_MS = 10000;
    const ARTWORK_BACKGROUND = '#15191c';
    const CLOCK_SAMPLE_MS = 30000;
    const MAX_CLOCK_SAMPLES = 240;

    const params = new URLSearchParams(location.search);
    const debug = params.get('abpDebug') === '1';

    if (window.AndroidBackgroundPlayer) return;
    // Settings loads enabled plugins too, but has no player.
    if (typeof createStream !== 'function' || typeof destroyStream !== 'function' ||
        !document.querySelector('.playbutton')) return;
    if (!/Android/i.test(navigator.userAgent) && !debug) return;

    let enabled = false;
    let wantPlay = false;
    let audio = null;
    let generation = 0;
    let retries = 0;
    let everPlayed = false;
    let retryTimer = null;
    let ticker = null;
    let pausedAt = 0;
    let progress = { time: -1, at: 0 };
    let lastLeadRestart = 0;
    let station = { key: '', ps: '', candidate: '', oldLogo: '', since: 0 };
    let published = '';
    let artworkCache = { source: '', artwork: null };
    let connectedAt = 0;
    let lastClockSample = 0;
    const log = [];
    const startups = [];
    const clock = [];

    // ---- diagnostics (kept in memory only, no addresses and no RDS text) ----

    function note(event, detail) {
        log.push({ ms: Math.round(performance.now()), utc: new Date().toISOString(), event, hidden: document.hidden, ...detail });
        if (log.length > MAX_LOG) log.shift();
    }

    function leadSeconds() {
        const ranges = audio?.buffered;
        return ranges?.length ? ranges.end(ranges.length - 1) - audio.currentTime : 0;
    }

    function report() {
        return {
            plugin: VERSION,
            userAgent: navigator.userAgent,
            enabled,
            wantPlay,
            retries,
            // Milliseconds from each connection attempt to the "playing" event.
            startups,
            // Drift = change in wallMs minus change in mediaMs within one connection.
            clock,
            mediaSession: 'mediaSession' in navigator,
            element: audio && {
                paused: audio.paused,
                currentTime: audio.currentTime,
                readyState: audio.readyState,
                networkState: audio.networkState,
                leadSeconds: leadSeconds()
            },
            events: log
        };
    }

    // ---- page integration ----

    function toast(type, message) {
        if (typeof sendToast === 'function') sendToast(type, 'Background player', message, false, false);
    }

    function pageVolume() {
        const value = Number(document.getElementById('volumeSlider')?.value ?? 1);
        return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
    }

    function setPlayIcon(playing) {
        for (const icon of document.querySelectorAll('.playbutton .fa-solid')) {
            icon.classList.toggle('fa-stop', playing);
            icon.classList.toggle('fa-play', !playing);
        }
    }

    // `Stream` and `shouldReconnect` are lexical globals of 3las/main.js, not window properties.
    function stopStandardPlayer() {
        if (!Stream) return false;
        const context = Stream.Fallback?.Audio;
        const wakeLock = Stream.WakeLock?.LockElement;
        shouldReconnect = false;
        destroyStream();
        // The core leaves both of these open, which would compete with the audio element.
        if (context && context.state !== 'closed') Promise.resolve(context.close()).catch(() => {});
        if (typeof wakeLock?.release === 'function') Promise.resolve(wakeLock.release()).catch(() => {});
        else if (typeof wakeLock?.pause === 'function') wakeLock.pause();
        return true;
    }

    function startStandardPlayer() {
        shouldReconnect = true;
        createStream();
        if (!Stream) return;
        Stream.Start();
        setPlayIcon(true);
    }

    // ---- media session ----

    function cleanText(value) {
        return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    }

    function setPlaybackState(state) {
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = state;
    }

    /** The image shown by the Station Logo plugin, once it is loaded and belongs to this frequency. */
    function stationLogo(key) {
        for (const id of ['station-logo-phone', 'station-logo']) {
            const image = document.getElementById(id);
            // The plugin starts with a 1x1 placeholder and has a generic image for unknown stations.
            if (!image?.complete || image.naturalWidth <= 1 || /\/default-logo\./.test(image.src)) continue;
            const frequency = Number(image.getAttribute('data-frequency'));
            if (frequency && key && frequency.toFixed(2) !== key) continue;
            if (image.src === station.oldLogo && performance.now() - station.since < STALE_LOGO_MS) continue;
            return image;
        }
        return null;
    }

    /** Fits the logo in a square PNG, because Android crops wide images and may not draw SVG. */
    function logoArtwork(image) {
        if (artworkCache.source === image.src) return artworkCache.artwork;
        let artwork;
        try {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = ARTWORK_SIZE;
            const context = canvas.getContext('2d');
            const scale = ARTWORK_SIZE * 0.9 / Math.max(image.naturalWidth, image.naturalHeight);
            const width = image.naturalWidth * scale;
            const height = image.naturalHeight * scale;
            context.fillStyle = ARTWORK_BACKGROUND;
            context.fillRect(0, 0, ARTWORK_SIZE, ARTWORK_SIZE);
            context.drawImage(image, (ARTWORK_SIZE - width) / 2, (ARTWORK_SIZE - height) / 2, width, height);
            artwork = { src: canvas.toDataURL('image/png'), sizes: `${ARTWORK_SIZE}x${ARTWORK_SIZE}`, type: 'image/png' };
        } catch (_) {
            // Logos from another server cannot be read back; the browser loads those by address.
            artwork = { src: image.src };
        }
        artworkCache = { source: image.src, artwork };
        return artwork;
    }

    function publishMetadata() {
        if (!('mediaSession' in navigator) || typeof MediaMetadata !== 'function') return;
        const data = window.parsedData || {};
        const frequency = Number(data.freq);
        const key = Number.isFinite(frequency) && frequency > 0 ? frequency.toFixed(2) : '';
        if (key !== station.key) {
            const oldLogo = station.key ? artworkCache.source : '';
            station = { key, ps: '', candidate: '', oldLogo, since: performance.now() };
        }

        // A PS is used only after two identical readings, which filters scrolling and partial text.
        const raw = String(data.ps ?? '');
        const ps = raw.includes('?') ? '' : cleanText(raw.replace(/_/g, ' '));
        if (ps && ps === station.candidate) station.ps = ps;
        station.candidate = ps;

        const label = key ? `${key} MHz` : '';
        const title = cleanText(data.txInfo?.tx) || station.ps || (label ? `FM-DX · ${label}` : 'FM-DX');
        const text = cleanText(`${data.rt0 ?? ''} ${data.rt1 ?? ''}`);
        const metadata = { title, artist: text || label, album: cleanText(document.title) };
        const logo = stationLogo(key);
        const next = JSON.stringify([metadata, logo?.src]);
        if (next === published) return;
        published = next;
        metadata.artwork = [logo ? logoArtwork(logo) :
            { src: new URL('images/openradio_logo_neutral.png', document.baseURI).href, type: 'image/png' }];
        try {
            navigator.mediaSession.metadata = new MediaMetadata(metadata);
        } catch (error) {
            note('metadata-error', { name: error.name });
        }
    }

    function setSessionHandlers(active) {
        if (!('mediaSession' in navigator)) return;
        for (const [action, handler] of [['play', resume], ['pause', pause], ['stop', stop]]) {
            try {
                navigator.mediaSession.setActionHandler(action, active ? () => {
                    note(`session-${action}`);
                    handler();
                } : null);
            } catch (_) { /* action not supported by this browser */ }
        }
    }

    // ---- playback ----

    function clearRetry() {
        clearTimeout(retryTimer);
        retryTimer = null;
    }

    function releaseElement() {
        generation++;
        if (!audio) return;
        const old = audio;
        audio = null;
        old.pause();
        old.removeAttribute('src');
        old.load();
        old.remove();
    }

    function ensureElement() {
        if (audio) return audio;
        const element = new Audio();
        element.preload = 'none';
        const on = (type, handler) => element.addEventListener(type, () => {
            if (element !== audio) return;
            note(type, type === 'error' ? { code: element.error?.code } : undefined);
            handler?.();
        });
        on('playing', () => {
            if (connectedAt) {
                startups.push(Math.round(performance.now() - connectedAt));
                if (startups.length > MAX_LOG) startups.shift();
                connectedAt = 0;
                lastClockSample = 0;
            }
            clearRetry();
            everPlayed = true;
            retries = 0;
            pausedAt = 0;
            setPlaybackState('playing');
            setPlayIcon(true);
        });
        on('play', () => {
            // The system resumed the element itself, for example after a call. Return to the live signal.
            if (!pausedAt || element.paused) return;
            if (performance.now() - pausedAt > RESUME_LIVE_AFTER_MS) start();
            else {
                wantPlay = true;
                pausedAt = 0;
            }
        });
        on('pause', () => {
            // Calls, other players and headset removal pause the element. Do not fight them.
            // An element that is not paused reports a pause that a newer play() has replaced.
            if (!element.paused || element.ended || element.error || pausedAt) return;
            markPaused();
        });
        on('waiting');
        on('stalled');
        // The state check drops events that belong to a source replaced in the meantime.
        on('ended', () => { if (element.ended) scheduleRetry(); });
        on('error', () => { if (element.error) scheduleRetry(); });
        // Kept in the page, because some browsers track only attached media elements.
        element.hidden = true;
        document.body.appendChild(element);
        audio = element;
        return element;
    }

    function markPaused() {
        wantPlay = false;
        pausedAt = performance.now();
        clearRetry();
        setPlaybackState('paused');
        setPlayIcon(false);
    }

    function connect() {
        clearRetry();
        const element = ensureElement();
        const current = ++generation;
        pausedAt = 0;
        connectedAt = performance.now();
        progress = { time: -1, at: connectedAt };
        element.volume = pageVolume();
        // A new URL per connection guarantees the live signal instead of buffered audio.
        element.src = `${STREAM_URL}?t=${Date.now()}`;
        Promise.resolve(element.play()).catch((error) => {
            if (current !== generation || !wantPlay) return;
            note('play-rejected', { name: error.name });
            if (error.name !== 'NotAllowedError') return; // the element reports media errors itself
            stop();
            toast('warning', 'Tap Play to resume.');
        });
    }

    function start() {
        if (!enabled) return;
        stopStandardPlayer();
        wantPlay = true;
        retries = 0;
        setPlayIcon(true);
        setSessionHandlers(true);
        publishMetadata();
        if (!ticker) ticker = setInterval(tick, TICK_MS);
        note('start');
        connect();
    }

    /** Android may repeat the Play command; only a real resume opens a new connection. */
    function resume() {
        if (!wantPlay || retryTimer) start();
    }

    function pause() {
        if (!audio || !wantPlay) return;
        markPaused();
        audio.pause();
    }

    function stop() {
        note('stop');
        wantPlay = false;
        pausedAt = 0;
        published = '';
        clearRetry();
        clearInterval(ticker);
        ticker = null;
        releaseElement();
        setSessionHandlers(false);
        setPlaybackState('none');
        if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
        setPlayIcon(false);
    }

    function scheduleRetry() {
        if (!wantPlay) return;
        clearRetry();
        if (retries >= (everPlayed ? MAX_RETRIES : MAX_FIRST_RETRIES)) {
            if (everPlayed) {
                stop();
                toast('error', 'Connection lost. Tap Play to try again.');
            } else disableForSession();
            return;
        }
        const delay = Math.min(15000, 1000 * 2 ** retries++);
        note('retry', { delay, attempt: retries });
        retryTimer = setTimeout(connect, delay);
    }

    function sampleClock(now) {
        if (now - lastClockSample < CLOCK_SAMPLE_MS) return;
        lastClockSample = now;
        clock.push({
            connection: generation,
            wallMs: Math.round(now),
            mediaMs: Math.round(audio.currentTime * 1000),
            leadMs: Math.round(leadSeconds() * 1000),
            hidden: document.hidden
        });
        if (clock.length > MAX_CLOCK_SAMPLES) clock.shift();
    }

    function tick() {
        publishMetadata();
        const now = performance.now();
        if (!wantPlay) {
            if (pausedAt && now - pausedAt > PAUSE_RELEASE_MS) stop();
            return;
        }
        // The watchdog must not replace a reconnection that is already scheduled.
        if (!audio || retryTimer) return;
        if (audio.currentTime !== progress.time) {
            progress = { time: audio.currentTime, at: now };
            sampleClock(now);
        } else if (now - progress.at > STALL_MS) {
            note('stall');
            scheduleRetry();
            return;
        }
        // Audio queued during a network interruption would keep playback behind the live signal.
        const lead = leadSeconds();
        if (lead > MAX_LEAD_SECONDS && now - lastLeadRestart > LEAD_COOLDOWN_MS) {
            lastLeadRestart = now;
            note('behind-live', { lead });
            connect();
        }
    }

    // ---- mode switch ----

    function updateButton() {
        const button = document.getElementById(BUTTON_ID);
        if (!button) return;
        button.textContent = `Background: ${enabled ? 'on' : 'off'}`;
        button.setAttribute('aria-pressed', String(enabled));
        button.style.opacity = enabled ? '1' : '0.65';
    }

    /** Returns control to the original player. The saved choice is kept for the next visit. */
    function disableForSession() {
        note('disabled');
        stop();
        enabled = false;
        document.getElementById(BUTTON_ID)?.remove();
        toast('warning', 'Not available on this server. Tap Play for standard audio.');
    }

    async function checkServer() {
        try {
            const response = await fetch(STREAM_URL, { method: 'HEAD', cache: 'no-store' });
            note('server-check', { status: response.status });
            // 503 means that the listener limit is reached, not that the route is missing.
            if (response.ok || response.status === 503) return;
            if (enabled) disableForSession();
            else document.getElementById(BUTTON_ID)?.remove();
        } catch (error) {
            note('server-check', { name: error.name });
        }
    }

    function setEnabled(value) {
        if (value === enabled) return;
        note('mode', { enabled: value });
        if (value) {
            enabled = true;
            if (stopStandardPlayer()) start();
        } else {
            const wasPlaying = wantPlay;
            stop();
            enabled = false;
            if (wasPlaying) startStandardPlayer();
        }
        try { localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0'); } catch (_) { /* storage unavailable */ }
        updateButton();
        toast('info', enabled ? 'On. Audio starts with a longer delay.' : 'Off. Low-latency audio is used.');
    }

    // The FM-DX plugin panel is hidden on phones, so the switch sits above the bottom tray.
    function addButton(id, bottom, handler) {
        const button = document.createElement('button');
        button.id = id;
        button.type = 'button';
        button.style.cssText = `position:fixed;right:12px;bottom:${bottom}px;z-index:10;width:auto;height:36px;` +
            'padding:0 14px;border-radius:18px;font-size:13px;';
        button.addEventListener('click', handler);
        document.body.appendChild(button);
        return button;
    }

    function init() {
        addButton(BUTTON_ID, 80, () => setEnabled(!enabled));
        if (debug) addButton(`${BUTTON_ID}-log`, 124, saveReport).textContent = 'Save log';
        updateButton();
        checkServer();
    }

    function saveReport() {
        const url = URL.createObjectURL(new Blob([JSON.stringify(report(), null, 2)], { type: 'application/json' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `android-background-player-${Date.now()}.json`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
    }

    // Capture phase: runs before the core handler, whatever the script order is.
    document.addEventListener('click', (event) => {
        if (!enabled || !event.target.closest?.('.playbutton')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (wantPlay) stop();
        else start();
    }, true);
    document.addEventListener('input', (event) => {
        if (audio && event.target.id === 'volumeSlider') audio.volume = pageVolume();
    });
    document.addEventListener('visibilitychange', () => { if (enabled) note('visibility'); });
    window.addEventListener('pageshow', (event) => { if (event.persisted) note('pageshow'); });
    window.addEventListener('online', () => {
        if (wantPlay && audio && (audio.error || audio.ended)) connect();
    });

    try { enabled = localStorage.getItem(STORAGE_KEY) === '1'; } catch (_) { /* storage unavailable */ }
    window.AndroidBackgroundPlayer = Object.freeze({ version: VERSION, report });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
})();
