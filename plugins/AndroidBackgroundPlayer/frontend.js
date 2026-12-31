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

    const VERSION = '1.0.1';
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
    // Station details must stay unchanged this long before they are shown.
    const SETTLE_MS = 5000;
    const INCOMPLETE_MS = 15000;
    const METADATA_INTERVAL_MS = 20000;
    const RECEIVER_NAME = document.title;
    const ARTWORK_BACKGROUND = '#15191c';
    const CLOCK_SAMPLE_MS = 30000;
    const MAX_CLOCK_SAMPLES = 240;
    // Meters of other plugins need this long to fall to zero on the silent context.
    const CONTEXT_CLOSE_MS = 5000;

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
    // The previous element. It keeps the Android player open until the new connection is audible.
    let outgoing = null;
    let generation = 0;
    let retries = 0;
    let everPlayed = false;
    let retryTimer = null;
    let ticker = null;
    let pausedAt = 0;
    let progress = { time: -1, at: 0 };
    let lastLeadRestart = 0;
    let station = { key: '', fields: {}, oldLogo: '', since: 0 };
    // The last accepted transmitter and the frequency it belongs to.
    let transmitter = { id: '', key: '' };
    let published = null;
    let artworkCache = { source: '', artwork: null };
    let connectedAt = 0;
    // Elements that have been heard. The browser accepts them for playback again.
    const heard = new WeakSet();
    // The outgoing element still plays while a connection that lags behind is replaced.
    let outgoingPlays = false;
    // Lets the server recognise the short overlap between two connections of this page.
    const CLIENT_ID = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('');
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
        // A context closed at once would freeze the meters of other plugins on their last reading.
        if (context) setTimeout(() => {
            if (context.state !== 'closed') Promise.resolve(context.close()).catch(() => {});
        }, CONTEXT_CLOSE_MS);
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

    /**
     * Returns the last value that stayed unchanged long enough, or undefined before that.
     * Values that always arrive complete are accepted at once.
     */
    function settle(name, value, now, complete = false) {
        const field = station.fields[name] ??= { value, at: now };
        if (field.value !== value) {
            field.value = value;
            field.at = now;
        }
        if (complete || now - field.at >= SETTLE_MS) field.settled = value;
        return field.settled;
    }

    /** Collects what the page knows about the station. Runs from page load, so that Play finds it ready. */
    function observeStation() {
        const now = performance.now();
        const data = window.parsedData || {};
        const frequency = Number(data.freq);
        const key = Number.isFinite(frequency) && frequency > 0 ? frequency.toFixed(2) : '';
        if (key !== station.key) {
            const oldLogo = station.key ? artworkCache.source : '';
            station = { key, fields: {}, oldLogo, since: now };
        }
        // After retuning, the server repeats the previous transmitter until it finds another one.
        const id = String(data.txInfo?.id || data.txInfo?.tx || '');
        const current = Boolean(key && id) && (id !== transmitter.id || key === transmitter.key);
        if (current) transmitter = { id, key };
        const name = current ? cleanText(data.txInfo.tx) : '';
        const rawPs = String(data.ps ?? '');
        const ps = rawPs.includes('?') ? '' : cleanText(rawPs.replace(/_/g, ' '));
        // RadioText has two buffers that hold separate messages; the flag names the one on air.
        const texts = [cleanText(data.rt0), cleanText(data.rt1)];
        const text = Number(data.rt_flag) === 1 ? texts[1] || texts[0] : texts[0] || texts[1];
        const logo = stationLogo(key);
        // Without a confirmed frequency, a logo may belong to a station passed while retuning.
        const logoReady = Boolean(logo) && (!station.oldLogo || Number(logo.getAttribute('data-frequency')).toFixed(2) === key);
        const title = settle('title', name || ps, now, Boolean(name));
        const artist = settle('artist', text, now);
        const logoSource = settle('logo', logo?.src ?? '', now, logoReady);
        if (logo && logo.src === logoSource) logoArtwork(logo);

        const label = key ? `${key} MHz` : '';
        return {
            now,
            key,
            named: Boolean(name),
            hasLogo: Boolean(logoSource),
            complete: [title, artist, logoSource].every((value) => value !== undefined),
            title: title || (label ? `FM-DX · ${label}` : 'FM-DX'),
            artist: artist || label,
            artwork: (logoSource && logoSource === artworkCache.source && artworkCache.artwork) ||
                { src: new URL('images/openradio_logo_neutral.png', document.baseURI).href, type: 'image/png' }
        };
    }

    /**
     * Chrome for Android redraws the notification three times for every metadata change,
     * which restarts its scrolling text. Changes are therefore grouped and limited.
     */
    function publishMetadata(info) {
        if (!('mediaSession' in navigator) || typeof MediaMetadata !== 'function') return;
        const { now, key, named, hasLogo, title, artist, artwork } = info;
        const complete = info.complete || now - station.since >= INCOMPLETE_MS;
        if (published && published.key === key) {
            // A name from the database and the first logo are worth an immediate update.
            const urgent = (named && title !== published.title) || (hasLogo && !published.hasLogo);
            if (!urgent && (!complete || (published.complete && now - published.at < METADATA_INTERVAL_MS))) return;
            if (published.title === title && published.artist === artist && published.artwork === artwork.src) {
                published.complete = true;
                return;
            }
        }
        published = { key, hasLogo, title, artist, artwork: artwork.src, complete, at: now };
        try {
            navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album: RECEIVER_NAME, artwork: [artwork] });
            note('metadata');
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

    function discard(element) {
        if (!element) return;
        element.pause();
        element.removeAttribute('src');
        element.load();
        element.remove();
    }

    function releaseOutgoing() {
        const old = outgoing;
        outgoing = null;
        outgoingPlays = false;
        discard(old);
    }

    function releaseElements() {
        generation++;
        const old = audio;
        audio = null;
        discard(old);
        releaseOutgoing();
    }

    function createElement() {
        const element = new Audio();
        element.preload = 'none';
        const on = (type, handler) => element.addEventListener(type, () => {
            if (element === outgoing && type === 'pause' && outgoingPlays && !element.error) {
                // A call or another player interrupted the only audible element.
                outgoingPlays = false;
                note('pause-outgoing');
                pause();
                return;
            }
            if (element !== audio) return;
            note(type, type === 'error' ? { code: element.error?.code } : undefined);
            handler?.();
        });
        on('playing', () => {
            // A late event must not undo a pause.
            if (!wantPlay || element.paused) return;
            heard.add(element);
            releaseOutgoing();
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
        return element;
    }

    function markPaused() {
        wantPlay = false;
        pausedAt = performance.now();
        clearRetry();
        setPlaybackState('paused');
        setPlayIcon(false);
    }

    /**
     * Opens a new live connection. Changing the source of the only element would leave the
     * browser without a player for a moment, and Android would close and reopen its controls.
     */
    function connect() {
        clearRetry();
        if (audio && heard.has(audio)) {
            releaseOutgoing();
            outgoing = audio;
            outgoingPlays = !audio.paused && !audio.error && !audio.ended;
        } else discard(audio);
        audio = createElement();
        play(audio);
    }

    function play(element) {
        const current = ++generation;
        pausedAt = 0;
        connectedAt = performance.now();
        progress = { time: -1, at: connectedAt };
        element.volume = pageVolume();
        // A new URL per connection guarantees the live signal instead of buffered audio.
        element.src = `${STREAM_URL}?c=${CLIENT_ID}&t=${Date.now()}`;
        Promise.resolve(element.play()).catch((error) => {
            if (current !== generation || !wantPlay) return;
            note('play-rejected', { name: error.name });
            if (error.name !== 'NotAllowedError') return; // the element reports media errors itself
            if (outgoing) {
                // This browser allows playback only on the element that the user started.
                discard(audio);
                audio = outgoing;
                outgoing = null;
                outgoingPlays = false;
                play(audio);
                return;
            }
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
        // Never let audio buffered before the pause be heard while the live signal loads.
        audio?.pause();
        setPlaybackState('playing');
        setSessionHandlers(true);
        publishMetadata(observeStation());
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
        outgoingPlays = false;
        audio.pause();
        outgoing?.pause();
    }

    function stop() {
        note('stop');
        wantPlay = false;
        pausedAt = 0;
        published = null;
        clearRetry();
        releaseElements();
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
        const info = observeStation();
        if (wantPlay) publishMetadata(info);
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

    function removeSwitch() {
        clearInterval(ticker);
        document.getElementById(BUTTON_ID)?.remove();
    }

    /** Returns control to the original player. The saved choice is kept for the next visit. */
    function disableForSession() {
        note('disabled');
        stop();
        enabled = false;
        removeSwitch();
        toast('warning', 'Not available on this server. Tap Play for standard audio.');
    }

    async function checkServer() {
        try {
            const response = await fetch(STREAM_URL, { method: 'HEAD', cache: 'no-store' });
            note('server-check', { status: response.status });
            // 503 means that the listener limit is reached, and other server errors come from a proxy
            // while FM-DX restarts. Neither means that the route is missing.
            if (response.ok || response.status >= 500) return;
            if (enabled) disableForSession();
            else removeSwitch();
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
        ticker = setInterval(tick, TICK_MS);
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
        if (event.target.id !== 'volumeSlider') return;
        for (const element of [audio, outgoing]) if (element) element.volume = pageVolume();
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
