'use strict';

/*
 * Android Background Player - server part.
 *
 * Exposes the MP3 stream that FM-DX Webserver already encodes as a plain HTTP
 * response, so a browser can play it through a regular <audio src> element.
 * No extra encoder is started and no core file is changed: every HTTP listener
 * joins the native MP3 client set through a small adapter.
 */

const audioServer = require('../../server/stream/3las.server');
const router = require('../../server/endpoints');
const helpers = require('../../server/helpers');
const { serverConfig } = require('../../server/server_config');
const { logInfo, logError } = require('../../server/console');

const TAG = '[Android Background Player]';
const ROUTE = '/android-background-player/live.mp3';
const MAX_LISTENERS = 50;
const MAX_LISTENERS_PER_IP = 4;
// About 16 s of audio at 128 kbps. A client that falls further behind is dropped.
const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_SYNC_BYTES = 8 * 1024;
const BAN_RECHECK_MS = 30 * 1000;

const cleanIp = (ip) => String(ip || '').trim().replace(/^::ffff:/, '');

/** Same address resolution as the core, including releases without helpers.getClient(). */
function getClient(req) {
    if (typeof helpers.getClient === 'function') return helpers.getClient(req);
    const ip = cleanIp(String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0]);
    return { ip, isLocal: !ip || ip === '127.0.0.1' || ip === '::1' || /^(10\.|192\.168\.|172\.16\.)/.test(ip) };
}

function isBanned(req) {
    if (typeof helpers.isBanned === 'function') return Boolean(helpers.isBanned(req));
    const addresses = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').map(cleanIp);
    return (serverConfig.webserver.banlist || []).some((entry) =>
        String(Array.isArray(entry) ? entry[0] : entry).split(',').some((ip) => addresses.includes(cleanIp(ip))));
}

async function isBannedNetwork(client) {
    if (client.isLocal || typeof helpers.isBannedAS !== 'function') return false;
    return Boolean(await helpers.isBannedAS(client.ip));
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
    constructor(request, response, ip, onClose) {
        this.request = request;
        this.response = response;
        this.ip = ip;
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
    const clients = server.FallbackClients.mp3;

    const recheck = setInterval(() => {
        for (const listener of listeners) if (isBanned(listener.request)) listener.Destroy();
    }, BAN_RECHECK_MS);
    recheck.unref();

    const refuse = (response, status, message) => {
        response.status(status).set('Cache-Control', 'no-store').type('text/plain').send(message);
    };
    const overLimit = (client) => {
        if (listeners.size >= MAX_LISTENERS) return true;
        if (client.isLocal) return false;
        let count = 0;
        for (const listener of listeners) if (listener.ip === client.ip) count++;
        return count >= MAX_LISTENERS_PER_IP;
    };

    return async (request, response) => {
        const client = getClient(request);
        let banned = true;
        try {
            banned = isBanned(request) || await isBannedNetwork(client);
        } catch (error) {
            logError(`${TAG} Access check failed: ${error.message}`);
        }
        if (response.destroyed) return;
        // Browsers send this header; it stops other sites from embedding the stream.
        if (banned || request.headers['sec-fetch-site'] === 'cross-site') return refuse(response, 403, 'Forbidden');
        if (overLimit(client)) {
            response.set('Retry-After', '30');
            return refuse(response, 503, 'Too many listeners');
        }

        response.status(200).set({
            'Content-Type': 'audio/mpeg',
            'Cache-Control': 'no-store, no-transform',
            'Accept-Ranges': 'none',
            'X-Content-Type-Options': 'nosniff',
            'X-Accel-Buffering': 'no'
        });
        if (request.method === 'HEAD') return response.end();

        request.socket.setNoDelay(true);
        response.flushHeaders();
        const listener = new HttpListener(request, response, client.ip, (closed) => {
            listeners.delete(closed);
            clients.delete(closed);
        });
        listeners.add(listener);
        clients.add(listener);
    };
}

audioServer.waitUntilReady.then(() => {
    const server = audioServer.Server;
    if (!(server?.FallbackClients?.mp3 instanceof Set) || !server.FallbackProvider?.mp3 || typeof router?.get !== 'function') {
        logError(`${TAG} This FM-DX Webserver version is not supported. The plugin stays inactive.`);
        return;
    }
    router.get(ROUTE, createHandler(server));
    logInfo(`${TAG} Native MP3 stream available at ${ROUTE}`);
}).catch((error) => logError(`${TAG} Initialisation failed: ${error.message}`));

if (process.env.NODE_ENV === 'test') {
    module.exports = { ROUTE, MAX_LISTENERS_PER_IP, MAX_BUFFERED_BYTES, findFrameStart, createHandler };
}
