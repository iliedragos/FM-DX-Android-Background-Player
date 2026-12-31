'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');

const PLUGIN = path.resolve(__dirname, '../plugins/AndroidBackgroundPlayer/frontend_server.js');
const AUDIO = '../../server/stream/3las.server';
const FRAME = Buffer.concat([Buffer.from([0xff, 0xfb, 0x94, 0x00]), Buffer.alloc(380, 1)]);

function load({ helpers = {}, banlist = [], server, bitrate, coreLoadsAudio = true } = {}) {
    const native = server === undefined ? { FallbackClients: { mp3: new Set() }, FallbackProvider: { mp3: {} } } : server;
    const routes = {};
    const errors = [];
    const audio = coreLoadsAudio && { waitUntilReady: Promise.resolve(), Server: native };
    const stubs = {
        '../../server/endpoints': { get: (route, handler) => { routes[route] = handler; } },
        '../../server/helpers': helpers,
        '../../server/server_config': { serverConfig: { webserver: { banlist }, audio: { audioBitrate: bitrate } } },
        '../../server/console': { logInfo() {}, logError: (message) => errors.push(message) }
    };
    const { _load, _resolveFilename } = Module;
    Module._load = function (request, ...rest) {
        // Loading the audio server from the plugin stops FM-DX Webserver 1.3.9 and older.
        assert.notEqual(request, AUDIO);
        return Object.hasOwn(stubs, request) ? stubs[request] : _load.call(this, request, ...rest);
    };
    Module._resolveFilename = function (request, ...rest) {
        return request === AUDIO ? AUDIO : _resolveFilename.call(this, request, ...rest);
    };
    delete require.cache[PLUGIN];
    if (audio) require.cache[AUDIO] = { exports: audio };
    try { return { api: require(PLUGIN), native, routes, errors }; } finally {
        Object.assign(Module, { _load, _resolveFilename });
        delete require.cache[AUDIO];
    }
}

async function serve(t, options) {
    const loaded = load(options);
    await new Promise(setImmediate);
    const handler = loaded.routes[loaded.api.ROUTE];
    const server = http.createServer((req, res) => {
        // Minimal Express response surface used by the plugin.
        res.status = (code) => { res.statusCode = code; return res; };
        res.set = (name, value) => {
            for (const [key, item] of typeof name === 'object' ? Object.entries(name) : [[name, value]]) res.setHeader(key, item);
            return res;
        };
        res.type = (value) => res.set('Content-Type', value);
        res.send = (body) => res.end(body);
        req.query = Object.fromEntries(new URL(req.url, 'http://host').searchParams);
        handler(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const open = (headers = {}, method = 'GET', query = '') => new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: loaded.api.ROUTE + query, headers, method, agent: false }, (res) => {
            res.on('error', () => {});
            resolve({ req, res });
        });
        req.on('error', reject);
        req.end();
    });
    return { ...loaded, open, port: server.address().port };
}
const until = async (check) => {
    for (let i = 0; i < 200; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
    assert.fail('condition not reached');
};
const broadcast = (native, chunk) => native.FallbackClients.mp3.forEach((client) => client.SendBinary(chunk));

test('streams native MP3 from a frame boundary and releases the client', async (t) => {
    const { native, open } = await serve(t);
    const { req, res } = await open();
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'audio/mpeg');
    assert.match(res.headers['cache-control'], /no-store/);
    assert.equal(res.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(res.headers['content-length'], undefined);
    assert.equal(native.FallbackClients.mp3.size, 1);
    const first = new Promise((resolve) => res.once('data', resolve));
    broadcast(native, Buffer.from([1, 2, 3]));
    broadcast(native, Buffer.concat([Buffer.from([4, 5]), FRAME]));
    assert.deepEqual(await first, FRAME);
    req.destroy();
    await until(() => native.FallbackClients.mp3.size === 0);
});

test('HEAD answers without joining the listeners', async (t) => {
    const { native, open } = await serve(t);
    const { res } = await open({}, 'HEAD');
    assert.equal(res.statusCode, 200);
    assert.equal(native.FallbackClients.mp3.size, 0);
});

test('applies the ban list with and without the newer core helper', async (t) => {
    const viaHelper = await serve(t, { helpers: { isBanned: () => ['x'] } });
    assert.equal((await viaHelper.open()).res.statusCode, 403);
    const legacy = await serve(t, { banlist: [['203.0.113.7,203.0.113.8', 'now', 'never', 'reason']] });
    assert.equal((await legacy.open({ 'x-forwarded-for': '203.0.113.8' })).res.statusCode, 403);
    assert.equal((await legacy.open({ 'x-forwarded-for': '203.0.113.9' })).res.statusCode, 200);
    // A forged entry in front of the address added by the proxy does not hide it.
    assert.equal((await legacy.open({ 'x-forwarded-for': '10.0.0.1, 203.0.113.8' })).res.statusCode, 403);
});

test('applies network bans and fails closed when the check fails', async (t) => {
    const remote = { 'x-forwarded-for': '203.0.113.9' };
    const banned = await serve(t, { helpers: { isBannedAS: async () => true } });
    assert.equal((await banned.open(remote)).res.statusCode, 403);
    const failing = await serve(t, { helpers: { isBannedAS: async () => { throw new Error('lookup'); } } });
    assert.equal((await failing.open(remote)).res.statusCode, 403);
    assert.equal(failing.native.FallbackClients.mp3.size, 0);
});

test('refuses cross-site embedding', async (t) => {
    const { open } = await serve(t);
    assert.equal((await open({ 'sec-fetch-site': 'cross-site' })).res.statusCode, 403);
    assert.equal((await open({ 'sec-fetch-site': 'same-site' })).res.statusCode, 403);
    assert.equal((await open({ 'sec-fetch-site': 'same-origin' })).res.statusCode, 200);
    // Plain HTTP: browsers send no Fetch Metadata.
    const forwarded = { 'x-forwarded-host': 'radio.example' };
    assert.equal((await open({ ...forwarded, referer: 'http://other.example/' })).res.statusCode, 403);
    assert.equal((await open({ ...forwarded, referer: 'http://radio.example/' })).res.statusCode, 200);
    // Some proxies forward the default port or keep the case that the visitor typed.
    assert.equal((await open({ 'x-forwarded-host': 'Radio.example:80', referer: 'http://radio.example/' })).res.statusCode, 200);
    assert.equal((await open({ 'x-forwarded-host': 'radio.example:443', referer: 'https://radio.example/' })).res.statusCode, 200);
    assert.equal((await open({ 'x-forwarded-host': 'radio.example:81', referer: 'http://radio.example/' })).res.statusCode, 403);
    assert.equal((await open({ referer: 'http://radio.example/' })).res.statusCode, 200);
});

test('limits listeners per address', async (t) => {
    const { api, open } = await serve(t);
    const headers = { 'x-forwarded-for': '203.0.113.9' };
    for (let i = 0; i < api.MAX_LISTENERS_PER_IP; i++) assert.equal((await open(headers)).res.statusCode, 200);
    assert.equal((await open(headers)).res.statusCode, 503);
    assert.equal((await open({ 'x-forwarded-for': '192.168.1.2, 203.0.113.9' })).res.statusCode, 503);
    assert.equal((await open({ 'x-forwarded-for': '203.0.113.10' })).res.statusCode, 200);
});

test('a replacement connection of the same page fits at the limit, once', async (t) => {
    const { api, open } = await serve(t);
    const headers = { 'x-forwarded-for': '203.0.113.9' };
    const query = `?c=${'ab'.repeat(12)}`;
    const status = async (from, value) => (await open(from, 'GET', value)).res.statusCode;
    assert.equal(await status(headers, query), 200);
    for (let i = 1; i < api.MAX_LISTENERS_PER_IP; i++) await open(headers);
    assert.equal(await status(headers, `?c=${'cd'.repeat(12)}`), 503);
    assert.equal(await status(headers, query), 200);
    assert.equal(await status(headers, query), 503);
});

test('private 172.16.0.0/12 clients are local, neighbours are not', async (t) => {
    const { api, open } = await serve(t);
    for (let i = 0; i <= api.MAX_LISTENERS_PER_IP; i++) {
        assert.equal((await open({ 'x-forwarded-for': '172.20.1.1' })).res.statusCode, 200);
    }
    for (let i = 0; i < api.MAX_LISTENERS_PER_IP; i++) await open({ 'x-forwarded-for': '172.32.1.1' });
    assert.equal((await open({ 'x-forwarded-for': '172.32.1.1' })).res.statusCode, 503);
});

test('IPv6 listeners are limited per /64 network, local addresses are not', async (t) => {
    const { api, open } = await serve(t);
    const status = async (ip) => (await open({ 'x-forwarded-for': ip })).res.statusCode;
    for (let i = 0; i <= api.MAX_LISTENERS_PER_IP; i++) {
        assert.equal(await status(`fd12:3456::${i}`), 200);
        assert.equal(await status(`fe80::${i}%eth0`), 200);
        assert.equal(await status('0:0:0:0:0:0:0:1'), 200);
        assert.equal(await status('FE80:0:0:0:0:0:0:1'), 200);
    }
    for (let i = 1; i <= api.MAX_LISTENERS_PER_IP; i++) assert.equal(await status(`2001:db8::${i}`), 200);
    assert.equal(await status('2001:db8:0:0:aaaa:bbbb:cccc:dddd'), 503);
    assert.equal(await status('2001:0db8::1:2:3:4'), 503);
    assert.equal(await status('2001:db8:0:1::1'), 200);
    assert.equal(await status('2001:db8::1:2:3:4:5'), 200);
});

test('IPv4 addresses written as IPv6 keep their own limit and bans', async (t) => {
    const { api, open } = await serve(t, { banlist: [['203.0.113.7'], ['2001:DB8:0:0:0:0:0:7']] });
    const status = async (ip) => (await open({ 'x-forwarded-for': ip })).res.statusCode;
    for (let i = 10; i <= 10 + api.MAX_LISTENERS_PER_IP; i++) assert.equal(await status(`0:0:0:0:0:ffff:203.0.113.${i}`), 200);
    for (let i = 1; i < api.MAX_LISTENERS_PER_IP; i++) assert.equal(await status('203.0.113.10'), 200);
    assert.equal(await status('::FFFF:cb00:710a'), 503);
    assert.equal(await status('::ffff:cb00:7107'), 403);
    assert.equal(await status('2001:db8::7'), 403);
});

test('requests that wait for a slow lookup count towards the limits', async (t) => {
    const waiting = [];
    const { api, native, open } = await serve(t, { helpers: { isBannedAS: () => new Promise((resolve) => waiting.push(resolve)) } });
    const remote = { 'x-forwarded-for': '203.0.113.9' };
    const pending = Array.from({ length: api.MAX_LISTENERS_PER_IP }, () => open(remote));
    await until(() => waiting.length === api.MAX_LISTENERS_PER_IP);
    assert.equal((await open(remote)).res.statusCode, 503);
    assert.equal(waiting.length, api.MAX_LISTENERS_PER_IP, 'a refused request starts no lookup');
    waiting.forEach((resolve) => resolve(false));
    for (const { res } of await Promise.all(pending)) assert.equal(res.statusCode, 200);
    assert.equal(native.FallbackClients.mp3.size, api.MAX_LISTENERS_PER_IP);
    assert.equal((await open(remote)).res.statusCode, 503);
});

test('a visitor who leaves during the lookup frees the place', async (t) => {
    const waiting = [];
    const { api, native, open, port } = await serve(t, { helpers: { isBannedAS: () => new Promise((resolve) => waiting.push(resolve)) } });
    const headers = { 'x-forwarded-for': '203.0.113.9' };
    const requests = Array.from({ length: api.MAX_LISTENERS_PER_IP }, () => http.get({ port, path: api.ROUTE, headers, agent: false }).on('error', () => {}));
    await until(() => waiting.length === api.MAX_LISTENERS_PER_IP);
    assert.equal((await open(headers)).res.statusCode, 503);
    requests.forEach((request) => request.destroy());
    await new Promise((resolve) => setTimeout(resolve, 50));
    http.get({ port, path: api.ROUTE, headers, agent: false }).on('error', () => {});
    await until(() => waiting.length === api.MAX_LISTENERS_PER_IP + 1);
    assert.equal(native.FallbackClients.mp3.size, 0);
    waiting.forEach((resolve) => resolve(true));
});

test('waits for the slowest answer of the core and then admits the listener', async (t) => {
    // 1.5 seconds for the address, then 5 seconds until the core gives up on the ban list.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let called = false;
    const isBannedAS = () => { called = true; return new Promise((resolve) => setTimeout(() => resolve(false), 6500)); };
    const { open } = await serve(t, { helpers: { isBannedAS } });
    let answered = false;
    const pending = open({ 'x-forwarded-for': '203.0.113.9' }).then((answer) => { answered = true; return answer; });
    while (!called) await new Promise(setImmediate);
    t.mock.timers.tick(6499);
    for (let i = 0; i < 200; i++) await new Promise(setImmediate);
    assert.equal(answered, false);
    t.mock.timers.tick(1);
    assert.equal((await pending).res.statusCode, 200);
});

test('a hanging network lookup is refused after the timeout', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let called = false;
    const { api, open } = await serve(t, { helpers: { isBannedAS: () => { called = true; return new Promise(() => {}); } } });
    const pending = open({ 'x-forwarded-for': '203.0.113.9' });
    while (!called) await new Promise(setImmediate);
    t.mock.timers.tick(api.NETWORK_CHECK_TIMEOUT_MS);
    assert.equal((await pending).res.statusCode, 403);
});

test('rechecks survive errors and drop newly banned networks', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let broken = false;
    let banned = false;
    const helpers = {
        isBanned: () => { if (broken) throw new Error('ban list'); return false; },
        isBannedAS: async () => banned
    };
    const { api, native, open, errors } = await serve(t, { helpers });
    await open({ 'x-forwarded-for': '203.0.113.9' });
    broken = true;
    t.mock.timers.tick(api.BAN_RECHECK_MS);
    await new Promise(setImmediate);
    assert.equal(errors.length, 1);
    assert.equal(native.FallbackClients.mp3.size, 1);
    broken = false;
    banned = true;
    t.mock.timers.tick(api.BAN_RECHECK_MS * api.NETWORK_RECHECK_EVERY);
    for (let i = 0; i < 500 && native.FallbackClients.mp3.size; i++) await new Promise(setImmediate);
    assert.equal(native.FallbackClients.mp3.size, 0);
});

test('drops a slow client without affecting another listener', async (t) => {
    const { native, open } = await serve(t);
    const slow = await open();
    slow.res.pause();
    const good = await open();
    let received = 0;
    good.res.on('data', (chunk) => { received += chunk.length; });
    const chunk = Buffer.concat(Array(128).fill(FRAME));
    let sent = 0;
    for (let i = 0; i < 600 && native.FallbackClients.mp3.size > 1; i++) {
        broadcast(native, chunk);
        sent += chunk.length;
        await new Promise((r) => setTimeout(r, 2));
    }
    await until(() => native.FallbackClients.mp3.size === 1);
    await until(() => received === sent);
});

test('the slow client limit follows the bitrate', () => {
    assert.equal(load().api.MAX_BUFFERED_BYTES, 256000);
    assert.equal(load({ bitrate: '320k' }).api.MAX_BUFFERED_BYTES, 640000);
});

test('stays inactive on an unsupported core', async () => {
    const { routes, errors } = load({ server: {} });
    await new Promise(setImmediate);
    assert.deepEqual(routes, {});
    assert.equal(errors.length, 1);
});

test('stays inactive when the core has not loaded the audio server', async () => {
    const { routes, errors } = load({ coreLoadsAudio: false });
    await new Promise(setImmediate);
    assert.deepEqual(routes, {});
    assert.equal(errors.length, 1);
});
