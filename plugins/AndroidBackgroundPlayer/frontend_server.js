'use strict';

/*
 * Android Background Player - server part.
 *
 * Exposes the MP3 stream that FM-DX Webserver already encodes as a plain HTTP
 * response, so a browser can play it through a regular <audio src> element.
 * No extra encoder is started and no core file is changed: every HTTP listener
 * joins the native MP3 client set through a small adapter.
 */

const { isIPv6 } = require('node:net');
const router = require('../../server/endpoints');
const helpers = require('../../server/helpers');
const { serverConfig } = require('../../server/server_config');
const { logInfo, logError } = require('../../server/console');

// Before FM-DX Webserver 1.3.10 this file is a separate program, and loading it here stops the
// whole server. Newer versions have already loaded it, so only a loaded module is used.
const audioServer = require.cache[require.resolve('../../server/stream/3las.server')]?.exports;

const TAG = '[Android Background Player]';
const ROUTE = '/android-background-player/live.mp3';
const MAX_LISTENERS = 50;
const MAX_LISTENERS_PER_IP = 4;
// A client that falls further behind is dropped. The limit follows the configured bitrate.
const MAX_BUFFERED_SECONDS = 16;
const BITRATE_KBPS = Math.min(320, Math.max(32, Number.parseInt(serverConfig.audio?.audioBitrate, 10) || 128));
const MAX_BUFFERED_BYTES = MAX_BUFFERED_SECONDS * BITRATE_KBPS * 1000 / 8;
const CLIENT_ID = /^[0-9a-f]{24}$/;
const MAX_SYNC_BYTES = 8 * 1024;
const BAN_RECHECK_MS = 30 * 1000;
// Network lookups may use a rate-limited service, so they are repeated less often.
const NETWORK_RECHECK_EVERY = 10;
// The core waits up to 6.5 seconds for its two services and then lets the listener in.
const NETWORK_CHECK_TIMEOUT_MS = 10 * 1000;

/** One spelling per address: compressed lower case IPv6, and IPv4 also when it is written as IPv6. */
function cleanIp(ip) {
    const address = String(ip || '').trim().split('%')[0];
    if (!isIPv6(address)) return address;
    const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
    if (!mapped) return canonical;
    return mapped.slice(1).flatMap((part) => [Number.parseInt(part, 16) >> 8, Number.parseInt(part, 16) & 255]).join('.');
}

const isPrivateIp = (ip) => ip === '::1' ||
    /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/.test(ip);
const peerIp = (req) => cleanIp(req.socket.remoteAddress);

function forwardedIps(req) {
    return String(req.headers['x-forwarded-for'] || '').split(',').map(cleanIp).filter(Boolean);
}

/** One IPv6 customer owns a whole /64 network, so the limit counts networks instead of addresses. */
function limitKey(ip) {
    if (!isIPv6(ip)) return ip;
    const [head, tail] = ip.split('::').map((part) => part.split(':').filter(Boolean));
    const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
    return groups.slice(0, 4).join(':');
}

/**
 * Forwarded addresses count only when the connection comes from a proxy on this
 * machine or network. The entry nearest to that proxy is used, because a client
 * can write anything in front of it.
 */
function getClient(req) {
    const peer = peerIp(req);
    const ip = (isPrivateIp(peer) && forwardedIps(req).reverse().find((address) => !isPrivateIp(address))) || peer;
    return { ip, limitKey: limitKey(ip), isLocal: isPrivateIp(ip) };
}

function isBanned(req) {
    if (typeof helpers.isBanned === 'function' && helpers.isBanned(req)) return true;
    const addresses = [peerIp(req), ...forwardedIps(req)];
    return (serverConfig.webserver.banlist || []).some((entry) =>
        String(Array.isArray(entry) ? entry[0] : entry).split(',').some((ip) => addresses.includes(cleanIp(ip))));
}

/** Rejects when the lookup takes too long, so a request cannot wait for it forever. */
async function isBannedNetwork(client) {
    if (client.isLocal || typeof helpers.isBannedAS !== 'function') return false;
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('network lookup timed out')), NETWORK_CHECK_TIMEOUT_MS);
    });
    try {
        return Boolean(await Promise.race([helpers.isBannedAS(client.ip), timeout]));
    } finally {
        clearTimeout(timer);
    }
}

/**
 * True when another site embeds the stream. Browsers omit Sec-Fetch-Site on plain
 * HTTP, where the referring page is compared instead. A proxy that hides the public
 * host name makes that comparison impossible, so such requests are accepted and the
 * browser itself blocks the audio, because of Cross-Origin-Resource-Policy.
 */
function isForeignPage(req) {
    const site = req.headers['sec-fetch-site'];
    if (site) return site !== 'same-origin' && site !== 'none';
    const source = req.headers.origin || req.headers.referer;
    if (!source) return false;
    const publicHost = req.headers['x-forwarded-host'];
    if (!publicHost && isPrivateIp(peerIp(req))) return false;
    try {
        const page = new URL(source);
        // Parsed like the page address, because a proxy may write the default port.
        const own = new URL(`${page.protocol}//${String(publicHost || req.headers.host).split(',')[0].trim()}`);
        return page.host !== own.host;
    } catch (_) {
        return true;
    }
}

/** Offset of the first plausible MPEG Layer III frame header, or -1. */
function findFrameStart(buffer) {
    for (let i = 0; i + 2 < buffer.length; i++) {
        if (buffer[i] !== 0xff || (buffer[i + 1] & 0xe0) !== 0xe0) continue;
        const version = (buffer[i + 1] >> 3) & 3;
        const layer = (buffer[i + 1] >> 1) & 3;
        const bitrate = buffer[i + 2] >> 4;
        const sampleRate = (buffer[i + 2] >> 2) & 3;
        if (version !== 1 && layer === 1 && bitrate !== 0 && bitrate !== 15 && sampleRate !== 3) return i;
    }
    return -1;
}

/** Implements the part of the 3LAS StreamClient interface that the MP3 provider uses. */
class HttpListener {
    constructor(request, response, client, id, onClose) {
        this.request = request;
        this.response = response;
        this.client = client;
        this.id = id;
        this.pending = Buffer.alloc(0);
        this.synced = false;
        this.closed = false;
        response.once('close', () => {
            this.closed = true;
            onClose(this);
        });
        response.on('error', () => this.Destroy());
    }

    SendBinary(chunk) {
        if (this.closed || this.response.destroyed) return;
        if (this.response.writableLength > MAX_BUFFERED_BYTES) {
            this.Destroy();
            return;
        }
        if (this.synced) {
            this.response.write(chunk);
            return;
        }
        // The encoder output is not chunked on frame boundaries.
        this.pending = Buffer.concat([this.pending, chunk]);
        const start = findFrameStart(this.pending);
        if (start < 0) {
            if (this.pending.length > MAX_SYNC_BYTES) this.Destroy();
            return;
        }
        this.synced = true;
        this.response.write(this.pending.subarray(start));
        this.pending = null;
    }

    Destroy() {
        this.response.destroy();
    }
}

function createHandler(server) {
    const listeners = new Set();
    // Requests that wait for the network lookup. They hold a place, so that a slow lookup cannot pile them up.
    const admissions = new Set();
    const clients = server.FallbackClients.mp3;

    // A failed recheck keeps the listener, which passed the same check when it connected.
    const recheckListener = async (listener, includeNetwork) => {
        try {
            if (isBanned(listener.request) || (includeNetwork && await isBannedNetwork(listener.client))) listener.Destroy();
        } catch (error) {
            logError(`${TAG} Access recheck failed: ${error.message}`);
        }
    };
    let rounds = 0;
    const recheck = setInterval(() => {
        const includeNetwork = ++rounds % NETWORK_RECHECK_EVERY === 0;
        for (const listener of listeners) recheckListener(listener, includeNetwork);
    }, BAN_RECHECK_MS);
    recheck.unref();

    const refuse = (response, status, message) => {
        response.status(status).set('Cache-Control', 'no-store').type('text/plain').send(message);
    };
    // A page keeps its previous connection until the next one is audible, so one connection
    // with the same identifier and network takes no additional place.
    const overLimit = (client, id) => {
        const all = [...listeners, ...admissions];
        const own = all.filter((entry) => entry.client.limitKey === client.limitKey);
        const replaced = id && own.filter((entry) => entry.id === id).length === 1 ? 1 : 0;
        if (all.length - replaced >= MAX_LISTENERS) return true;
        return !client.isLocal && own.length - replaced >= MAX_LISTENERS_PER_IP;
    };

    return async (request, response) => {
        const client = getClient(request);
        const id = typeof request.query?.c === 'string' && CLIENT_ID.test(request.query.c) ? request.query.c : '';
        const admission = { client, id };
        let banned = true;
        try {
            if (isBanned(request) || isForeignPage(request)) return refuse(response, 403, 'Forbidden');
            if (overLimit(client, id)) {
                response.set('Retry-After', '30');
                return refuse(response, 503, 'Too many listeners');
            }
            admissions.add(admission);
            response.once('close', () => admissions.delete(admission));
            banned = await isBannedNetwork(client);
        } catch (error) {
            logError(`${TAG} Access check failed: ${error.message}`);
        } finally {
            // Nothing below waits, so the place passes directly to the listener.
            admissions.delete(admission);
        }
        if (response.destroyed) return;
        if (banned) return refuse(response, 403, 'Forbidden');

        response.status(200).set({
            'Content-Type': 'audio/mpeg',
            'Cache-Control': 'no-store, no-transform',
            'Accept-Ranges': 'none',
            'X-Content-Type-Options': 'nosniff',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Accel-Buffering': 'no'
        });
        if (request.method === 'HEAD') return response.end();

        request.socket.setNoDelay(true);
        response.flushHeaders();
        const listener = new HttpListener(request, response, client, id, (closed) => {
            listeners.delete(closed);
            clients.delete(closed);
        });
        listeners.add(listener);
        clients.add(listener);
    };
}

Promise.resolve(audioServer?.waitUntilReady).then(() => {
    const server = audioServer?.Server;
    if (!(server?.FallbackClients?.mp3 instanceof Set) || !server.FallbackProvider?.mp3 || typeof router?.get !== 'function') {
        logError(`${TAG} This FM-DX Webserver version is not supported (1.3.10 or newer is needed). The plugin stays inactive.`);
        return;
    }
    router.get(ROUTE, createHandler(server));
    logInfo(`${TAG} Native MP3 stream available at ${ROUTE}`);
}).catch((error) => logError(`${TAG} Initialisation failed: ${error.message}`));

if (process.env.NODE_ENV === 'test') {
    module.exports = { ROUTE, MAX_LISTENERS_PER_IP, MAX_BUFFERED_BYTES, BAN_RECHECK_MS, NETWORK_RECHECK_EVERY, NETWORK_CHECK_TIMEOUT_MS };
}
