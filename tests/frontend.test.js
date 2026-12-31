'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.resolve(__dirname, '../plugins/AndroidBackgroundPlayer/frontend.js'), 'utf8');
const flush = () => new Promise(setImmediate);

function page({ stored = null, userAgent = 'Android', mediaSession = true, playbutton = true, search = '', status = 200 } = {}) {
    let now = 1000;
    const timers = new Map();
    let timerId = 0;
    const listeners = {};
    const elements = [];
    const calls = { created: 0, started: 0, destroyed: 0, contextClosed: 0, wakeReleased: 0, toasts: [] };
    const handlers = {};
    const buttons = {};
    const icon = { set: new Set(['fa-play']), classList: { toggle: (name, on) => (on ? icon.set.add(name) : icon.set.delete(name)) } };
    const element = () => ({
        handlers: {}, attributes: {}, style: {}, remove() { delete buttons[this.id]; },
        addEventListener(type, handler) { this.handlers[type] = handler; },
        setAttribute(key, value) { this.attributes[key] = value; }
    });
    const canvas = () => ({
        getContext: () => ({ fillRect() {}, drawImage(image, x, y, w, h) { calls.drawnSource = image.src; calls.drawn = [x, y, w, h].map(Math.round); calls.tainted = image.remote; } }),
        toDataURL() { if (!calls.drawn) return 'data:blank'; if (calls.tainted) throw new Error('tainted'); return 'data:image/png;base64,LOGO'; }
    });
    class FakeAudio {
        constructor() {
            Object.assign(this, { paused: true, ended: false, error: null, currentTime: 0, volume: 1, events: {}, plays: 0, reject: null });
            this.buffered = { length: 0 };
            this.url = '';
            this.reject = FakeAudio.reject;
            elements.push(this);
        }
        get src() { return this.url; }
        set src(value) { this.url = value; this.error = null; this.ended = false; this.paused = true; }
        fail() { this.error = { code: 2 }; this.fire('error'); }
        addEventListener(type, handler) { this.events[type] = handler; }
        fire(type) { this.events[type]?.(); }
        play() { this.plays++; this.paused = false; return this.reject ? Promise.reject(this.reject) : Promise.resolve(); }
        pause() { this.paused = true; }
        hear() { assert.deepEqual([this.plays > 0, this.paused], [true, false], 'the element must be playing'); this.fire('playing'); }
        removeAttribute() { this.src = ''; }
        load() {}
        remove() { this.attached = false; }
    }
    FakeAudio.reject = null;
    const slider = { value: '0.4' };
    const context = {
        console, crypto: globalThis.crypto, Uint8Array, URL, URLSearchParams, Promise, Audio: FakeAudio,
        performance: { now: () => now },
        Date: class extends Date { static now() { return now; } },
        location: { search },
        navigator: { userAgent, ...(mediaSession ? { mediaSession: { playbackState: 'none', metadata: null, setActionHandler: (a, h) => { handlers[a] = h; } } } : {}) },
        MediaMetadata: class { constructor(data) { Object.assign(this, data); } },
        localStorage: { getItem: () => stored, setItem: (_k, v) => { stored = v; } },
        document: {
            hidden: false, title: 'Receiver', baseURI: 'http://host/', readyState: 'complete',
            querySelector: () => (playbutton ? {} : null), querySelectorAll: () => [icon],
            getElementById: (id) => (id === 'volumeSlider' ? slider : buttons[id] || null),
            addEventListener: (type, handler) => { listeners[type] = handler; },
            createElement: (tag) => (tag === 'canvas' ? canvas() : element()), body: { appendChild: (node) => { node.attached = true; buttons[node.id] = node; } }
        },
        fetch: async () => ({ ok: status === 200, status }),
        addEventListener: (type, handler) => { listeners[`window:${type}`] = handler; },
        setTimeout: (handler, delay) => { timers.set(++timerId, { handler, at: now + delay }); return timerId; },
        setInterval: (handler, delay) => { timers.set(++timerId, { handler, at: now + delay, every: delay }); return timerId; },
        clearTimeout: (id) => timers.delete(id), clearInterval: (id) => timers.delete(id),
        sendToast: (type, _title, message) => calls.toasts.push([type, message]),
        calls
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(`let Stream = null, shouldReconnect = true;
        function createStream() { calls.created++; Stream = { Start() { calls.started++; }, Fallback: { Audio: { state: 'running', close() { this.state = 'closed'; calls.contextClosed++; } } },
            WakeLock: { LockElement: { release() { calls.wakeReleased++; } } } }; }
        function destroyStream() { calls.destroyed++; Stream = null; }
        function currentContextState() { return Stream?.Fallback.Audio.state; }`, context);
    vm.runInContext(SOURCE, context);
    const advance = async (ms) => {
        const end = now + ms;
        for (;;) {
            const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            now = due[1].at;
            if (due[1].every) due[1].at += due[1].every; else timers.delete(due[0]);
            due[1].handler();
            await flush();
        }
        now = end;
    };
    const click = () => {
        let stopped = false;
        listeners.click({ target: { closest: () => ({}) }, preventDefault() {}, stopImmediatePropagation() { stopped = true; } });
        // The core handler runs only when the plugin let the click through.
        if (!stopped) vm.runInContext('if (Stream) destroyStream(); else { createStream(); Stream.Start(); }', context);
        return stopped;
    };
    return {
        context, calls, handlers, elements, icon, slider, listeners, advance, click, timers,
        setLogo: (logo) => { buttons['station-logo-phone'] = { complete: true, naturalWidth: 200, naturalHeight: 100, getAttribute: () => logo.frequency, ...logo }; },
        hasButton: () => Boolean(buttons['android-background-player-toggle']),
        toggle: () => buttons['android-background-player-toggle'].handlers.click(),
        stream: () => vm.runInContext('Stream', context),
        standardPlay: () => vm.runInContext('createStream()', context),
        stored: () => stored,
        audio: () => elements.at(-1),
        plays: () => elements.reduce((total, item) => total + item.plays, 0),
        live: () => elements.filter((item) => item.attached),
        rejectNew: (error) => { FakeAudio.reject = error; },
        lock: (value) => { for (const timer of timers.values()) timer.at += value - now; now = value; }
    };
}

test('does nothing outside Android and on pages without a player', () => {
    assert.equal(page({ userAgent: 'Windows' }).context.AndroidBackgroundPlayer, undefined);
    assert.equal(page({ playbutton: false }).context.AndroidBackgroundPlayer, undefined);
});

test('leaves the standard player alone while the mode is off', () => {
    const p = page();
    assert.equal(p.click(), false);
    assert.equal(p.calls.started, 1);
    assert.equal(p.elements.length, 0);
});

test('switching while playing stops 3LAS, frees its resources and starts one element', async () => {
    const p = page();
    p.standardPlay();
    p.toggle();
    assert.equal(p.stream(), null);
    // The silent context stays open for a moment, so that meters of other plugins fall to zero.
    assert.deepEqual([p.calls.contextClosed, p.calls.wakeReleased], [0, 1]);
    assert.equal(p.elements.length, 1);
    assert.equal(p.plays(), 1);
    assert.equal(p.audio().attached, true);
    assert.equal(p.audio().volume, 0.4);
    assert.equal(p.stored(), '1');
    p.toggle();
    assert.equal(p.audio().src, '');
    assert.notEqual(p.stream(), null);
    assert.equal(p.calls.started, 1);
    assert.equal(p.stored(), '0');
    await p.advance(4999);
    assert.equal(p.calls.contextClosed, 0);
    await p.advance(1);
    assert.equal(p.calls.contextClosed, 1, 'only the replaced context is closed');
    assert.equal(p.context.currentContextState(), 'running');
});

test('page button toggles playback and never reaches the core handler', () => {
    const p = page({ stored: '1' });
    assert.equal(p.click(), true);
    assert.equal(p.plays(), 1);
    assert.equal(p.icon.set.has('fa-stop'), true);
    assert.equal(p.click(), true);
    assert.equal(p.audio().src, '');
    assert.equal(p.icon.set.has('fa-play'), true);
    assert.equal(p.timers.size, 1);
});

test('session pause keeps the element and play returns to a new live connection', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    const first = p.audio().src;
    p.handlers.pause();
    p.audio().fire('pause');
    assert.equal(p.audio().paused, true);
    assert.equal(p.context.navigator.mediaSession.playbackState, 'paused');
    await p.advance(5 * 60 * 1000);
    assert.equal(p.plays(), 1);
    p.handlers.play();
    assert.deepEqual([p.elements[0].plays, p.elements[0].paused, p.audio().plays], [1, true, 1]);
    assert.equal(p.live().length, 2, 'the paused element keeps the Android player open');
    assert.equal(p.elements[0].src, first);
    p.audio().hear();
    assert.deepEqual(p.live(), [p.audio()]);
    assert.equal(p.plays(), 2);
    assert.notEqual(p.audio().src, first);
    assert.equal(new URL(p.audio().src, 'http://h/').pathname, new URL(first, 'http://h/').pathname);
});

test('a long pause releases the connection', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.handlers.pause();
    await p.advance(11 * 60 * 1000);
    assert.equal(p.audio().src, '');
    assert.equal(p.timers.size, 1);
});

test('a system interruption is respected; a system resume reconnects to live', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    p.audio().paused = true;
    p.audio().fire('pause');
    await p.advance(30000);
    assert.equal(p.plays(), 1);
    p.audio().paused = false;
    p.audio().fire('play');
    assert.equal(p.elements.length, 2);
    assert.deepEqual([p.elements[0].plays, p.elements[0].paused], [1, true]);
    assert.deepEqual([p.audio().plays, p.audio().paused], [1, false]);
});

test('retries are limited, and pause cancels them', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    p.audio().fail();
    await p.advance(1000);
    assert.equal(p.plays(), 2);
    p.audio().fail();
    p.handlers.pause();
    await p.advance(60000);
    assert.equal(p.plays(), 2);

    const q = page({ stored: '1' });
    q.click();
    for (let i = 0; i < 5; i++) { q.audio().fail(); await q.advance(5000); }
    assert.equal(q.plays(), 3);
    assert.equal(q.click(), false, 'the original player gets the next click');
    assert.equal(q.calls.started, 1);
});

test('a silent stall reconnects', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    const first = p.audio().src;
    await p.advance(20000);
    assert.equal(p.plays(), 2);
    assert.notEqual(p.audio().src, first);
});

test('playback far behind live reconnects', async () => {
    const p = page({ stored: '1' });
    p.lock(60000);
    p.click();
    p.audio().buffered = { length: 1, end: () => p.audio().currentTime + 15 };
    const first = p.audio().src;
    await p.advance(2000);
    assert.equal(p.plays(), 2);
    assert.notEqual(p.audio().src, first);
});

test('a rejected play asks for a tap and stops retrying', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.handlers.pause();
    p.rejectNew(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    p.handlers.play();
    await flush();
    assert.equal(p.calls.toasts.at(-1)[1], 'Tap Play to resume.');
    assert.equal(p.timers.size, 1);
});

test('events of a released element are ignored', () => {
    const p = page({ stored: '1' });
    p.click();
    const old = p.audio();
    p.click();
    old.fire('error');
    old.fire('playing');
    assert.equal(p.timers.size, 1);
    assert.equal(p.icon.set.has('fa-play'), true);
});

test('metadata: one update once details settle, no partial or repeated text', async () => {
    const p = page({ stored: '1' });
    const session = p.context.navigator.mediaSession;
    let updates = 0;
    let current = null;
    Object.defineProperty(session, 'metadata', { get: () => current, set(value) { current = value; if (value) updates++; } });
    const run = async (ms) => { for (let t = 0; t < ms; t += 2000) { p.audio().currentTime++; await p.advance(2000); } };
    const data = p.context.parsedData = { freq: '91.600', ps: 'PLAY____', rt0: 'Pub', rt1: 'Old message', rt_flag: 0 };
    p.click();
    assert.equal(current.title, 'FM-DX · 91.60 MHz');
    data.rt0 = 'Publicit';
    await run(2000);
    data.rt0 = '<b>Publicitate</b>\u0007';
    await run(4000);
    assert.equal(updates, 1, 'partial text is not published');
    await run(4000);
    assert.deepEqual([updates, current.title, current.artist], [2, 'PLAY', '<b>Publicitate</b>']);
    await run(60000);
    assert.equal(updates, 2);
    data.rt_flag = 1;
    await run(8000);
    assert.deepEqual([updates, current.artist], [3, 'Old message']);
    data.rt1 = 'Next message';
    await run(8000);
    assert.equal(updates, 3, 'updates are limited');
    await run(14000);
    assert.deepEqual([updates, current.artist], [4, 'Next message']);
    p.context.parsedData = { freq: '100.100', ps: '?', rt0: '', rt1: '' };
    await run(2000);
    assert.deepEqual([updates, current.title, current.artist], [5, 'FM-DX · 100.10 MHz', '100.10 MHz']);
});

test('details that settled before Play need a single update', async () => {
    const p = page({ stored: '1' });
    p.context.parsedData = { freq: '91.600', ps: 'PLAY', rt0: 'Text', rt1: '' };
    await p.advance(8000);
    p.click();
    assert.deepEqual([p.context.navigator.mediaSession.metadata.title, p.context.navigator.mediaSession.metadata.artist], ['PLAY', 'Text']);
});

test('works without Media Session', () => {
    const p = page({ stored: '1', mediaSession: false });
    p.click();
    assert.equal(p.plays(), 1);
    p.click();
});

test('volume slider controls the element', () => {
    const p = page({ stored: '1' });
    p.click();
    p.slider.value = '0.7';
    p.listeners.input({ target: { id: 'volumeSlider' } });
    assert.equal(p.audio().volume, 0.7);
});

test('the report contains no RDS text or address', () => {
    const p = page({ stored: '1' });
    p.context.parsedData = { freq: '91.600', ps: 'SECRET', rt0: 'SECRET' };
    p.click();
    assert.equal(/SECRET|http/.test(JSON.stringify(p.context.AndroidBackgroundPlayer.report())), false);
});

test('a missing server part returns control to the original player', async () => {
    const p = page({ stored: '1', status: 404 });
    await flush();
    assert.equal(p.hasButton(), false);
    assert.equal(p.click(), false);
    assert.equal(p.calls.started, 1);
    assert.equal(p.stored(), '1');
    assert.equal(p.timers.size, 0);
    const off = page({ status: 404 });
    await flush();
    assert.deepEqual([off.hasButton(), off.timers.size], [false, 0]);
    for (const status of [429, 502, 503]) {
        const temporary = page({ stored: '1', status });
        await flush();
        assert.equal(temporary.hasButton(), true);
        assert.equal(temporary.click(), true);
    }
});

test('start time and clock samples are recorded separately', async () => {
    const p = page({ stored: '1' });
    p.lock(60000);
    p.click();
    p.lock(61200);
    p.audio().hear();
    for (let i = 1; i <= 40; i++) { p.audio().currentTime = i * 2; await p.advance(2000); }
    const { startups, clock } = p.context.AndroidBackgroundPlayer.report();
    assert.deepEqual([...startups], [1200]);
    assert.equal(clock.length, 3);
    assert.equal(clock[2].wallMs - clock[0].wallMs, clock[2].mediaMs - clock[0].mediaMs);
});

test('events of a replaced source do not affect the new connection', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    for (const type of ['pause', 'error', 'ended']) p.audio().fire(type);
    assert.equal(p.context.AndroidBackgroundPlayer.report().wantPlay, true);
    assert.equal(p.context.AndroidBackgroundPlayer.report().retries, 0);
});

test('a stream that recovers before the retry is not interrupted', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    while (!p.context.AndroidBackgroundPlayer.report().retries) await p.advance(500);
    p.audio().hear();
    p.audio().currentTime = 5;
    await p.advance(3000);
    assert.equal(p.plays(), 1);
});

test('the watchdog does not cancel a long retry delay', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    for (let i = 0; i < 4; i++) { p.audio().fail(); await p.advance(1000 * 2 ** i); }
    const plays = p.plays();
    p.audio().fail();
    await p.advance(15000);
    assert.equal(p.plays(), plays + 1);
    assert.equal(p.context.AndroidBackgroundPlayer.report().retries, 5);
});

test('a repeated Play command does not reconnect', () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    p.handlers.play();
    p.handlers.play();
    assert.equal(p.plays(), 1);
});

test('station logo becomes the artwork and never outlives its frequency', async () => {
    const p = page({ stored: '1' });
    const artwork = () => p.context.navigator.mediaSession.metadata.artwork[0];
    const next = async (ms = 26000) => { for (let t = 0; t < ms; t += 2000) { p.audio().currentTime++; await p.advance(2000); } };
    p.context.parsedData = { freq: '91.600', ps: '' };
    p.click();
    assert.match(artwork().src, /openradio/);
    p.setLogo({ src: 'http://host/logos/E190.svg', frequency: '91.6' });
    await next();
    assert.equal(artwork().src, 'data:image/png;base64,LOGO');
    assert.deepEqual(p.calls.drawn, [26, 141, 461, 230]);
    p.context.parsedData = { freq: '100.100', ps: '' };
    await next(2000);
    assert.match(artwork().src, /openradio/);
    p.setLogo({ src: 'http://host/logos/E190.svg', frequency: '100.1' });
    await next(8000);
    assert.match(artwork().src, /openradio/, 'the old image is not reused right after retuning');
    p.setLogo({ src: 'https://logos.example/A.png', frequency: '100.1', remote: true });
    await next();
    assert.equal(artwork().src, 'https://logos.example/A.png');
    p.setLogo({ src: 'http://host/logos/default-logo.png', frequency: '100.1' });
    await next();
    assert.match(artwork().src, /openradio/);
    p.click();
    assert.equal(p.audio().attached, false);
});

test('pausing before the new connection is audible keeps the previous player', () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    const [first] = p.elements;
    for (let i = 0; i < 3; i++) { p.handlers.pause(); p.handlers.play(); }
    p.handlers.pause();
    assert.equal(p.live().length, 2);
    assert.equal(p.live()[0], first);
    assert.equal(p.live().every((item) => item.paused), true);
    p.click();
    p.click();
    assert.deepEqual(p.live(), []);
});

test('a reconnect while playing continues until the new connection is audible', async () => {
    const p = page({ stored: '1' });
    p.lock(60000);
    p.click();
    p.audio().hear();
    const first = p.audio();
    first.buffered = { length: 1, end: () => first.currentTime + 15 };
    await p.advance(2000);
    assert.equal(first.paused, false);
    p.audio().hear();
    assert.deepEqual([first.paused, p.live().length], [true, 1]);
});

test('falls back to the unlocked element when a new one may not play', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    const [first] = p.elements;
    p.handlers.pause();
    p.rejectNew(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    p.handlers.play();
    await flush();
    assert.deepEqual(p.live(), [first]);
    assert.deepEqual([first.plays, first.paused], [2, false]);
    assert.equal(p.calls.toasts.length, 0);
});

test('a call during a reconnect pauses both elements and is respected', async () => {
    const p = page({ stored: '1' });
    p.lock(60000);
    p.click();
    p.audio().hear();
    const first = p.audio();
    first.buffered = { length: 1, end: () => first.currentTime + 15 };
    await p.advance(2000);
    const second = p.audio();
    assert.notEqual(second, first);
    first.paused = true;
    first.fire('pause');
    assert.deepEqual([second.paused, p.context.AndroidBackgroundPlayer.report().wantPlay], [true, false]);
    second.fire('playing');
    assert.equal(p.live().length, 2, 'a late event does not undo the pause');
    assert.equal(p.context.navigator.mediaSession.playbackState, 'paused');
});

test('the unlocked element survives an error after the fallback', async () => {
    const p = page({ stored: '1' });
    p.click();
    p.audio().hear();
    const [first] = p.elements;
    p.handlers.pause();
    p.rejectNew(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    p.handlers.play();
    await flush();
    first.fail();
    await p.advance(1000);
    await flush();
    assert.deepEqual(p.live(), [first]);
    assert.deepEqual([first.plays, first.paused], [3, false]);
});

test('station name and logo are shown from the first moment', async () => {
    const p = page();
    p.context.parsedData = { freq: '91.600', ps: 'PLAY', rt0: 'Part', rt1: '', txInfo: { tx: 'Play Radio' } };
    p.setLogo({ src: 'http://host/logos/E190.png', frequency: '91.6' });
    p.standardPlay();
    p.toggle();
    const { title, artist, artwork } = p.context.navigator.mediaSession.metadata;
    assert.deepEqual([title, artist, artwork[0].src], ['Play Radio', '91.60 MHz', 'data:image/png;base64,LOGO']);
    assert.equal(p.calls.drawnSource, 'http://host/logos/E190.png');
});

const station = (freq, id, tx, ps = '') => ({ freq, ps, rt0: '', rt1: '', txInfo: { id, tx } });
const shown = (p) => p.context.navigator.mediaSession.metadata;
const listen = async (p, ms) => { for (let t = 0; t < ms; t += 2000) { p.audio().currentTime++; await p.advance(2000); } };

test('after retuning, the old name never appears and the new one appears without delay', async () => {
    const p = page({ stored: '1' });
    const tune = async (data, ms = 2000) => { p.context.parsedData = data; await listen(p, ms); return shown(p).title; };
    p.context.parsedData = station('91.600', 1, 'Play Radio');
    p.click();
    assert.equal(shown(p).title, 'Play Radio');
    await listen(p, 10000);
    assert.equal(await tune(station('100.100', 1, 'Play Radio'), 30000), 'FM-DX · 100.10 MHz');
    assert.equal(await tune(station('100.100', 2, 'Other Radio')), 'Other Radio');
    assert.equal(await tune(station('100.100', 3, 'Better Match')), 'Better Match', 'a corrected name is not delayed');
    // Fast retuning: the transmitter is still the one from two stations ago.
    assert.equal(await tune(station('88.000', 3, 'Better Match')), 'FM-DX · 88.00 MHz');
    assert.equal(await tune(station('89.000', 3, 'Better Match')), 'FM-DX · 89.00 MHz');
    // Back on its own frequency, also after a moment without a valid frequency.
    assert.equal(await tune(station('100.100', 3, 'Better Match')), 'Better Match');
    await tune(station('', 3, 'Better Match'));
    assert.equal(await tune(station('100.100', 3, 'Better Match')), 'Better Match');
    // The same network on another frequency has another transmitter.
    assert.equal(await tune(station('95.000', 4, 'Better Match')), 'Better Match');
});

test('a logo that loads late appears at once, an unconfirmed one waits', async () => {
    const p = page({ stored: '1' });
    p.context.parsedData = station('91.600', 1, 'Play Radio');
    await p.advance(8000);
    p.click();
    assert.match(shown(p).artwork[0].src, /openradio/);
    p.setLogo({ src: 'http://host/logos/A.png', frequency: '91.6' });
    await listen(p, 2000);
    assert.equal(p.calls.drawnSource, 'http://host/logos/A.png');
    assert.match(shown(p).artwork[0].src, /LOGO/);
    p.context.parsedData = station('100.100', 2, 'Other Radio');
    p.setLogo({ src: 'http://host/logos/passed.png', frequency: null });
    await listen(p, 4000);
    assert.match(shown(p).artwork[0].src, /openradio/);
    p.setLogo({ src: 'http://host/logos/B.png', frequency: null });
    await listen(p, 8000);
    assert.equal(p.calls.drawnSource, 'http://host/logos/B.png');
    assert.match(shown(p).artwork[0].src, /LOGO/);
});

test('a name equal to the shown PS does not cause an early update', async () => {
    const p = page({ stored: '1' });
    p.context.parsedData = station('91.600', '', '', 'PLAY');
    await p.advance(8000);
    p.click();
    const first = shown(p);
    p.context.parsedData = { ...station('91.600', 1, 'PLAY', 'PLAY'), rt0: 'New text' };
    await listen(p, 10000);
    assert.equal(shown(p), first);
    await listen(p, 14000);
    assert.equal(shown(p).artist, 'New text');
});

test('details are collected while the mode is off', async () => {
    const p = page();
    p.context.parsedData = { freq: '91.600', ps: '', rt0: 'Full text', rt1: '', txInfo: { tx: 'Play Radio' } };
    await p.advance(8000);
    p.standardPlay();
    p.toggle();
    assert.equal(p.context.navigator.mediaSession.metadata.artist, 'Full text');
});

test('all files carry the same version', () => {
    const root = path.resolve(__dirname, '..');
    const { version } = require(path.join(root, 'package.json'));
    assert.equal(page().context.AndroidBackgroundPlayer.version, version);
    assert.equal(require(path.join(root, 'plugins/AndroidBackgroundPlayer.js')).pluginConfig.version, version);
    assert.equal(require(path.join(root, 'VERIFICATION.json')).version, version);
    assert.ok(fs.readFileSync(path.join(root, 'README.md'), 'utf8').includes(`Version **${version}**`));
});
