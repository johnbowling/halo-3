// End-to-end smoke test: starts server.js on spare ports with a temporary data directory and plays the game's side
// of the contract against it (two consoles: sign-in, heartbeat, relay, host, search, join, arbitration, storage).
// usage: node server/test/smoke.js
'use strict';
const assert = require('assert');
const { spawn } = require('child_process');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const API = +(process.env.SMOKE_API_PORT || 18080);
const RELAY = +(process.env.SMOKE_RELAY_PORT || 13075);
const STORAGE = +(process.env.SMOKE_STORAGE_PORT || 18000);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h3srv-'));
const storageDir = path.join(dir, 'ts');
fs.mkdirSync(path.join(storageDir, 'default_hoppers', '00109'), { recursive: true });
fs.writeFileSync(path.join(storageDir, 'default_hoppers', '00109', 'game_set_006.bin'), 'GSET');

// Build minimal BLF matchmaking_hopper_011.bin (1 ranked team hopper + 1 unranked team hopper, retail delta=10)
// and manifest_001.bin referencing it, to verify server-side ranked skill delta widening and manifest stripping.
function buildTestHopperBlf(rankedDelta, socialDelta) {
    const bits = [];
    const pushBits = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    const pushStr = (s) => { for (let i = 0; i < s.length; i++) pushBits(s.charCodeAt(i), 8); pushBits(0, 8); };
    const pushZeroBits = (n) => { for (let i = 0; i < n; i++) bits.push(0); };
    const pushHopper = (name, id, hopperType, delta) => {
        pushStr(name);
        pushZeroBits(160); // game_set_hash
        pushBits(id, 16);  // hopper_identifier
        pushBits(1, 16);   // hopper_category
        pushBits(hopperType, 2);
        pushBits(1, 6);    // sort_key
        pushBits(1, 5);    // image_index
        pushBits(1, 16);   // xlast_index
        pushZeroBits(64 + 64 + 32 + 17 * 4);
        pushBits(0, 4); pushBits(3, 4); // party size 1..4
        pushBits(0, 4);    // hopper_access_bit = -1
        pushBits(2, 2);    // account_type_access
        pushZeroBits(9);   // 9 booleans
        pushBits(1, 2); pushBits(0, 2); pushBits(0, 2); pushBits(0, 1); // runtime filters
        pushZeroBits(4);   // guests_allowed..runtime_require_hosts
        pushBits(1, 2); pushBits(0, 2); pushBits(0, 2); pushBits(0, 2); // filters
        pushBits(0, 7); pushBits(0, 4); // quitter
        pushBits(10, 10); pushBits(0, 2); // rematch
        pushZeroBits(7 + 4 + 4 + 4); // repeated opponents
        pushBits(60, 10); pushBits(10, 10); pushBits(60, 10); // timers
        for (let i = 0; i < 16; i++) pushBits(50, 7); // chance_of_gathering
        pushBits(1, 2); pushBits(1, 2); // exp win/drop
        pushZeroBits(49 * 32); // minimum_mu_per_level
        for (let d = 0; d < 50; d++) pushBits(delta, 6); // maximum_skill_level_match_delta
        pushZeroBits(32 * 3 + 1); // trueskill sigma/beta/tau/adjust
        for (let w = 0; w < 16; w++) pushBits(50, 7); // draw + hillclimb + skill/quality weights
        if (hopperType === 3) { // ranked team 4v4
            pushBits(1, 3); pushBits(3, 3); pushBits(3, 3); // 2 teams, min 4, max 4
            pushBits(0, 3); pushBits(3, 4); pushBits(0, 3); pushBits(0, 1);
        } else { // unranked team 4v4
            pushBits(1, 3); pushBits(3, 3); pushBits(3, 3);
            pushBits(1, 1); pushBits(1, 1);
        }
    };
    pushBits(1, 3); // 1 category
    pushBits(1, 16); pushBits(0, 6); pushStr('Ranked');
    pushBits(2, 6); // 2 hoppers
    pushHopper('Team Slayer', 101, 3, rankedDelta);
    pushHopper('Social Slayer', 201, 2, socialDelta);
    const payload = Buffer.alloc(Math.ceil(bits.length / 8));
    for (let i = 0; i < bits.length; i++)
        if (bits[i]) payload[i >> 3] |= 1 << (7 - (i & 7));
    const blf = Buffer.alloc(48);
    blf.write('_blf', 0, 'latin1'); blf.writeInt32BE(48, 4); blf.writeInt16BE(1, 8); blf.writeInt16BE(2, 10);
    blf.writeUInt16BE(0xfffe, 12);
    const mhcf = Buffer.alloc(12 + payload.length);
    mhcf.write('mhcf', 0, 'latin1'); mhcf.writeInt32BE(mhcf.length, 4); mhcf.writeInt16BE(11, 8); mhcf.writeInt16BE(1, 10);
    payload.copy(mhcf, 12);
    const eof = Buffer.alloc(17);
    eof.write('_eof', 0, 'latin1'); eof.writeInt32BE(17, 4); eof.writeInt16BE(1, 8); eof.writeInt16BE(1, 10);
    eof.writeInt32BE(blf.length + mhcf.length, 12); eof[16] = 0;
    return Buffer.concat([blf, mhcf, eof]);
}

function buildTestManifestBlf(paths) {
    const blf = Buffer.alloc(48);
    blf.write('_blf', 0, 'latin1'); blf.writeInt32BE(48, 4); blf.writeInt16BE(1, 8); blf.writeInt16BE(2, 10);
    blf.writeUInt16BE(0xfffe, 12);
    const payload = Buffer.alloc(4 + paths.length * 100);
    payload.writeInt32BE(paths.length, 0);
    paths.forEach((p, i) => {
        payload.write(p, 4 + i * 100, 79, 'latin1');
        payload.fill(0xaa + i, 4 + i * 100 + 80, 4 + i * 100 + 100);
    });
    const onfm = Buffer.alloc(12 + payload.length);
    onfm.write('onfm', 0, 'latin1'); onfm.writeInt32BE(onfm.length, 4); onfm.writeInt16BE(1, 8); onfm.writeInt16BE(1, 10);
    payload.copy(onfm, 12);
    const eof = Buffer.alloc(17);
    eof.write('_eof', 0, 'latin1'); eof.writeInt32BE(17, 4); eof.writeInt16BE(1, 8); eof.writeInt16BE(1, 10);
    eof.writeInt32BE(blf.length + onfm.length, 12); eof[16] = 0;
    return Buffer.concat([blf, onfm, eof]);
}

fs.writeFileSync(path.join(storageDir, 'default_hoppers', 'matchmaking_hopper_011.bin'), buildTestHopperBlf(10, 10));
fs.writeFileSync(path.join(storageDir, 'default_hoppers', 'manifest_001.bin'),
    buildTestManifestBlf(['/default_hoppers/matchmaking_hopper_011.bin', '/default_hoppers/network_configuration_125.bin']));

const start = () => spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, SKILL_SETTLE_MS: '1000', BOT_TELEMETRY_MIN_INTERVAL_MS: '250', API_PORT: API, RELAY_PORT: RELAY,
        STORAGE_PORT: STORAGE, DATA_DIR: path.join(dir, 'data'), STORAGE_DIR: storageDir, PUBLIC_IP: '127.0.0.1' },
    stdio: ['ignore', 'inherit', 'inherit'],
});
let server = start();

function call(method, p, body, token, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
        const text = body === undefined ? '' : JSON.stringify(body);
        const headers = { 'X-Halo3-Protocol-Version': '1', Accept: 'application/json', ...extraHeaders };
        if (token)
            headers.Authorization = 'Bearer ' + token;
        if (text) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(text);
        }
        const req = http.request({ host: '127.0.0.1', port: API, method, path: p, headers }, (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve([res.statusCode, data ? JSON.parse(data) : null]));
        });
        req.on('error', reject);
        req.end(text);
    });
}

function callRaw(method, p, buf, token, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
        const headers = { 'X-Halo3-Protocol-Version': '1', Accept: 'application/json', 'Content-Length': buf.length, ...extraHeaders };
        if (token)
            headers.Authorization = 'Bearer ' + token;
        const req = http.request({ host: '127.0.0.1', port: API, method, path: p, headers }, (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => resolve([res.statusCode, data ? JSON.parse(data) : null]));
        });
        req.on('error', reject);
        req.end(buf);
    });
}

function rawStorage(request) {
    return new Promise((resolve) => {
        const s = net.connect(STORAGE, '127.0.0.1', () => s.write(request));
        let data = Buffer.alloc(0);
        s.on('data', (c) => (data = Buffer.concat([data, c])));
        s.on('end', () => resolve(data.toString('latin1')));
    });
}

const T = '/xlive/v1/titles/4D5307E6';
const b64 = (n, fill) => Buffer.alloc(n, fill).toString('base64');

function console_(name, macByte) {
    const mac = Buffer.from([2, 0, 0, 0, 0, macByte]);
    return { name, mac, macHex: mac.toString('hex').toUpperCase(), machineId: 'FA00' + mac.toString('hex').toUpperCase() };
}

function relayRequest(sock, packet, expectType) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('relay timeout')), 2000);
        sock.once('message', (msg) => {
            clearTimeout(timer);
            assert.strictEqual(msg[5], expectType);
            resolve(msg);
        });
        sock.send(packet, RELAY, '127.0.0.1');
    });
}

function header(type, mac) {
    const b = Buffer.alloc(12);
    b.writeUInt32BE(0x4833524c, 0);
    b[4] = 1;
    b[5] = type;
    mac.copy(b, 6);
    return b;
}

async function main() {
    await new Promise((r) => setTimeout(r, 600));
    const a = console_('Alpha One', 1), b = console_('Bravo Two', 2);

    // sign-in: create, taken, invalid, resume
    let [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: a.name });
    assert.strictEqual(st, 201);
    assert.match(body.xuid, /^0009[0-9A-F]{12}$/);
    a.xuid = body.xuid; a.token = body.token;
    [st] = await call('POST', '/xlive/v1/accounts', { gamertag: 'alpha one' });
    assert.strictEqual(st, 409);
    [st] = await call('POST', '/xlive/v1/accounts', { gamertag: 'way too long a gamertag' });
    assert.strictEqual(st, 400);
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: a.name }, a.token);
    assert.strictEqual(st, 200);
    assert.strictEqual(body.xuid, a.xuid);
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: b.name });
    b.xuid = body.xuid; b.token = body.token;

    for (const c of [a, b]) {
        [st] = await call('POST', '/xlive/v1/players', { xuid: c.xuid, gamertag: c.name, machineId: c.machineId,
            macAddress: c.macHex, hostAddress: '127.0.0.1', port: 3074, newInstance: true }, c.token);
        assert.strictEqual(st, 200);
    }
    // a guest of console a
    const guest = (BigInt('0x' + a.xuid) | (1n << 54n)).toString(16).toUpperCase().padStart(16, '0');
    [st] = await call('POST', '/xlive/v1/players', { xuid: guest, gamertag: 'Alpha One (1)', machineId: a.machineId,
        macAddress: a.macHex, hostAddress: '127.0.0.1', port: 3074 });
    assert.strictEqual(st, 200);
    [st] = await call('POST', '/xlive/v1/players', { xuid: guest, gamertag: 'x', machineId: b.machineId });
    assert.strictEqual(st, 403);

    // relay: tickets, register/ack, punch introductions, data forwarding
    for (const c of [a, b]) {
        [st, body] = await call('POST', '/xlive/v1/relay/ticket', {}, c.token);
        assert.strictEqual(st, 200);
        assert.notStrictEqual(body.ticket, c.token);
        c.sock = dgram.createSocket('udp4');
        await new Promise((r) => c.sock.bind(0, '127.0.0.1', r));
        const t = Buffer.from(body.ticket, 'latin1');
        const reg = Buffer.concat([header(1, c.mac), Buffer.from(c.xuid, 'hex'), Buffer.from('0102030405060708', 'hex'),
            Buffer.from([0, t.length]), t]);
        const ack = await relayRequest(c.sock, reg, 2);
        assert.strictEqual(ack.length, 20);
        assert.strictEqual(ack.readUInt16BE(10), c.sock.address().port);
        assert.strictEqual(ack.subarray(12, 20).toString('hex'), '0102030405060708');
    }
    const gotPeer = new Promise((r) => b.sock.once('message', r));
    const peer = await relayRequest(a.sock, Buffer.concat([header(3, a.mac), b.mac]), 4);
    assert.strictEqual(peer.subarray(6, 12).toString('hex'), b.mac.toString('hex'));
    assert.strictEqual(peer.readUInt16BE(16), b.sock.address().port);
    const peerB = await gotPeer;
    assert.strictEqual(peerB[5], 4);
    assert.strictEqual(peerB.subarray(6, 12).toString('hex'), a.mac.toString('hex'));
    const data = Buffer.concat([header(7, a.mac), b.mac, Buffer.from('H3SL-frame')]);
    const got = new Promise((r) => b.sock.once('message', r));
    a.sock.send(data, RELAY, '127.0.0.1');
    assert.ok((await got).equals(data));
    // spoofed sender (b's socket claiming a's MAC) is dropped
    b.sock.send(data, RELAY, '127.0.0.1');

    // a hosts a matchmaking lobby in hopper 109
    const sid = '8A1F33C07E2B9D04';
    const props = [{ id: '10000015', type: 'int32', value: 109 }];
    const ctxs = [{ id: '0000800A', value: 1 }, { id: '0000800B', value: 3 }];
    [st] = await call('POST', `${T}/sessions`, { sessionId: sid, flags: 0x3b, hostXuid: a.xuid, hostAddress: '127.0.0.1',
        macAddress: a.macHex, port: 3074, xnaddr: b64(36, 7), xnkey: b64(16, 9), publicSlots: 4, privateSlots: 0,
        properties: props, contexts: ctxs }, a.token);
    assert.strictEqual(st, 200);
    const search = (hopper, token, xuid) => call('POST', `${T}/sessions/search`, { procedureIndex: 0, maxResults: 50,
        numUsers: 1, excludeXuid: xuid, properties: [{ id: '10000015', type: 'int32', value: hopper }], contexts: ctxs }, token);
    [st, body] = await search(109, b.token, b.xuid);
    assert.deepStrictEqual(body.sessions, [], 'hidden until QoS is on');
    [st] = await call('POST', `${T}/sessions/${sid}/modify`, { qosEnabled: true }, a.token);
    assert.strictEqual(st, 200);
    [st, body] = await search(109, b.token, b.xuid);
    assert.strictEqual(body.sessions.length, 1);
    assert.strictEqual(body.sessions[0].xnaddr, b64(36, 7));
    [st, body] = await search(110, b.token, b.xuid);
    assert.strictEqual(body.sessions.length, 0, 'other hopper');
    [st, body] = await search(109, a.token, a.xuid);
    assert.strictEqual(body.sessions.length, 0, 'own lobby');

    // joins (idempotent, from both consoles), full, leave, arbitration
    for (const t of [a.token, b.token])
        [st] = await call('POST', `${T}/sessions/${sid}/join`, { players: [{ xuid: a.xuid, private: false },
            { xuid: guest, private: false }, { xuid: b.xuid, private: false }] }, t);
    assert.strictEqual(st, 200);
    [st, body] = await call('GET', `${T}/sessions/${sid}`, undefined, b.token);
    assert.strictEqual(body.filledPublicSlots, 3);
    assert.strictEqual(body.openPublicSlots, 1);
    [st] = await call('POST', `${T}/sessions/${sid}/join`, { players: [{ xuid: '0009000000000AAA' },
        { xuid: '0009000000000BBB' }] }, b.token);
    assert.strictEqual(st, 409);
    [st, body] = await call('POST', `${T}/sessions/${sid}/arbitration`, { nonce: '1A2B3C4D5E6F7081' }, b.token);
    assert.strictEqual(st, 200);
    assert.strictEqual(body.totalPlayers, 3);
    const byMachine = Object.fromEntries(body.machines.map((x) => [x.machineId, x.players.length]));
    assert.deepStrictEqual(byMachine, { [a.machineId]: 2, [b.machineId]: 1 });

    // migrate to b, then the GET echoes the new host
    [st] = await call('POST', `${T}/sessions/${sid}/migrate`, { hostXuid: b.xuid, hostAddress: '127.0.0.1',
        macAddress: b.macHex, port: 3074, xnaddr: b64(36, 8), xnkey: b64(16, 10) }, b.token);
    assert.strictEqual(st, 200);
    [st, body] = await call('GET', `${T}/sessions/${sid}`, undefined, a.token);
    assert.strictEqual(body.hostXuid, b.xuid);
    assert.strictEqual(body.xnkey, b64(16, 10));

    // title servers + storage
    [st, body] = await call('GET', `${T}/servers`, undefined, a.token);
    assert.deepStrictEqual(body.servers[0], { address: '127.0.0.1', port: STORAGE, flags: 0, description: '' });
    let r = await rawStorage('GET /storage/title/tracked/11855/default_hoppers/00109/game_set_006.bin HTTP/1.0\r\n\r\n');
    assert.ok(r.startsWith('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n') && r.endsWith('GSET'), r);
    r = await rawStorage('GET /storage/title/tracked/11855/default_hoppers/../x HTTP/1.0\r\n\r\n');
    assert.ok(r.startsWith('HTTP/1.1 404'));
    r = await rawStorage('POST /upload_server/stats.ashx HTTP/1.0\r\nContent-Length: 3\r\n\r\nabc');
    assert.ok(r.endsWith('DONE'));

    // stats: every console writes every player's numbers at the start of a match and again at the end
    const int = (id, value) => ({ id, type: 'int32', value });
    const write = (token, xuid, exp, penalty, completed, won) => call('POST', `${T}/sessions/${sid}/stats`, { xuid,
        flush: false, views: [
            { viewId: 4294901760, properties: [int('1000800A', 3)], contexts: [] },
            { viewId: 2, properties: [int('10000016', 1), int('10000003', 1), int('10000004', completed),
                int('10000005', won)], contexts: [] },
            { viewId: 1, properties: [int('10000006', exp), int('10000007', penalty), int('10000008', 1),
                int('1000000C', 1), int('1000000D', completed), int('1000000E', won), int('10000012', 1700000000),
                int('10000013', 1700000000 + exp), { id: '20000014', type: 'int64', value: 0 }], contexts: [] }] }, token);
    const read = async (xuid) => {
        const [status, out] = await call('POST', `${T}/stats/read`, { xuids: [xuid], specs: [
            { viewId: 1, columnIds: [4, 5, 7, 9, 10, 11, 12, 13, 14, 6, 8] }, { viewId: 2, columnIds: [4, 1, 2, 3] },
            { viewId: 4294901762, columnIds: [63, 64] }] }, a.token);
        assert.strictEqual(status, 200);
        assert.deepStrictEqual(out.views.map((v) => v.viewId), [1, 2, 4294901762]);
        return out.views.map((v) => v.rows.length
            ? Object.fromEntries(v.rows[0].columns.map((c) => [c.id, c.value])) : null);
    };
    assert.deepStrictEqual(await read(b.xuid), [null, null, null], 'nothing before the first match');
    for (const t of [a.token, b.token])
        [st] = await write(t, b.xuid, 0, 1, 0, 0);
    assert.strictEqual(st, 200);
    assert.deepStrictEqual(await read(b.xuid), [{ 4: 0, 5: 1, 7: 1, 13: 1, 12: 0, 14: 0, 6: 1700000000, 8: 1700000000 },
        { 4: 1, 2: 1, 1: 0, 3: 0 }, null], 'a game played and the quit penalty up front');
    for (const t of [a.token, b.token])
        await write(t, b.xuid, 1, 0, 1, 1);
    const won = [{ 4: 1, 5: 0, 7: 1, 13: 1, 12: 1, 14: 1, 6: 1700000000, 8: 1700000001 }, { 4: 1, 2: 1, 1: 1, 3: 1 }, null];
    assert.deepStrictEqual(await read(b.xuid), won, 'the end of the match replaces its start');
    await write(a.token, guest, 1, 0, 1, 1);
    await write(a.token, '0009000000000AAA', 1, 0, 1, 1);
    assert.deepStrictEqual(await read(guest), [null, null, null], 'guests keep nothing');
    await write(a.token, b.xuid, 0, 1, 0, 0); // the next match in the same session, which b quits
    assert.deepStrictEqual((await read(b.xuid))[0], { ...won[0], 5: 1, 13: 2, 8: 1700000000 });
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: 'Charlie Three' });
    const c = { name: 'Charlie Three', xuid: body.xuid, token: body.token };
    [st] = await write(c.token, b.xuid, 9, 0, 1, 1);
    assert.strictEqual(st, 403, 'not in the session');

    // bots: each bot profile keeps numbers of its own, taken only from the machine that hosted the match
    const bot = '0009B07000008003', oldBot = '0009B07000000203';
    const bsid = '8A1F33C07E2B9D05';
    [st] = await call('POST', `${T}/sessions`, { sessionId: bsid, flags: 0x3b, hostXuid: c.xuid, hostAddress: '127.0.0.1',
        macAddress: a.macHex, port: 3074, xnaddr: b64(36, 7), xnkey: b64(16, 9), publicSlots: 4, privateSlots: 0,
        properties: props, contexts: ctxs }, c.token);
    assert.strictEqual(st, 200);
    [st] = await call('POST', `${T}/sessions/${bsid}/join`, { players: [{ xuid: c.xuid }, { xuid: b.xuid }] }, c.token);
    assert.strictEqual(st, 200);
    const botWrite = (token, xuid, exp, completed, won) => call('POST', `${T}/sessions/${bsid}/stats`, { xuid,
        flush: false, views: [{ viewId: 1, properties: [int('10000006', exp), int('10000008', 30), int('1000000A', completed),
            int('1000000B', won), int('10000009', 1)], contexts: [] }] }, token);
    [st] = await botWrite(b.token, bot, 0, 0, 0);
    assert.strictEqual(st, 200);
    assert.deepStrictEqual((await read(bot))[0], null, 'a bot\'s numbers only from its host');
    await botWrite(c.token, bot, 0, 0, 0);
    await botWrite(b.token, bot, 9, 1, 1);
    await botWrite(c.token, bot, 1, 1, 1);
    assert.deepStrictEqual((await read(bot))[0], { 4: 1, 7: 30, 9: 1, 10: 1, 11: 1 }, 'the host\'s end of match');
    [st, body] = await call('POST', `${T}/stats/read`, { xuids: [bot], specs: [{ viewId: 1, columnIds: [4] }] }, b.token);
    assert.strictEqual(body.views[0].rows[0].gamertag, 'bot');
    await botWrite(c.token, oldBot, 1, 1, 1);
    assert.deepStrictEqual((await read(oldBot))[0], null, 'a bot xuid from before bot profiles');

    // the website's service record, leaderboard and gamertag search: public numbers only, readable from any site
    const web = (p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: API, path: p }, (res) => {
        let data = '';
        res.on('data', (x) => (data += x));
        res.on('end', () => resolve([res.statusCode, JSON.parse(data), res.headers]));
    }).on('error', reject));
    let [ws, rec, hdr] = await web('/web/v1/players/' + encodeURIComponent(b.name.toLowerCase()));
    assert.strictEqual(ws, 200);
    assert.strictEqual(hdr['access-control-allow-origin'], '*');
    assert.strictEqual(rec.gamertag, b.name);
    assert.deepStrictEqual([rec.exp, rec.expPenalty, rec.highestSkill, rec.social, rec.lastPlayed],
        [1, 1, 1, { played: 2, completed: 1, won: 1 }, new Date(1700000000 * 1000).toISOString()]);
    assert.deepStrictEqual(rec.playlists, [{ view: 2, played: 2, completed: 1, won: 1, skill: 1 }]);
    assert.ok(!JSON.stringify(rec).includes(b.xuid) && !('xuid' in rec), 'no xuid on the website');
    [ws, rec] = await web('/web/v1/leaderboard');
    assert.deepStrictEqual([ws, rec.total, rec.players.map((x) => x.gamertag)], [200, 1, [b.name]]);
    assert.ok(!JSON.stringify(rec).includes(b.xuid));
    [ws, rec] = await web('/web/v1/players?q=' + encodeURIComponent('o tw'));
    assert.deepStrictEqual(rec.players, [{ gamertag: b.name, hasStats: true }]);
    [ws, , hdr] = await web('/status');
    assert.strictEqual(hdr['access-control-allow-origin'], '*');
    // achievements the game sends (all of them each time) go on the service record, the earliest time of each kept
    [st] = await call('POST', '/xlive/v1/achievements', { achievements: [{ id: 6, earned: 1700000500 }] });
    assert.strictEqual(st, 401, 'only a signed-in player');
    [st, body] = await call('POST', '/xlive/v1/achievements',
        { achievements: [{ id: 6, earned: 1700000500 }, { id: 9, earned: 1700000100 }] }, b.token);
    assert.deepStrictEqual([st, body], [200, { count: 2 }]);
    [st, body] = await call('POST', '/xlive/v1/achievements',
        { achievements: [{ id: 6, earned: 1700000900 }, { id: 9, earned: 1700000000 }, { id: 12, earned: 99 }] }, b.token);
    assert.deepStrictEqual([st, body], [200, { count: 3 }]);
    [st] = await call('POST', '/xlive/v1/achievements', { achievements: [{ id: 0, earned: 1700000000 }] }, b.token);
    assert.strictEqual(st, 400, 'not an achievement id');
    [st] = await call('POST', '/xlive/v1/achievements', { achievements: 'all of them' }, b.token);
    assert.strictEqual(st, 400);
    [ws, rec] = await web('/web/v1/players/' + encodeURIComponent(b.name));
    assert.deepStrictEqual(rec.achievements.slice(0, 2), [{ id: 9, earned: new Date(1700000000 * 1000).toISOString() },
        { id: 6, earned: new Date(1700000500 * 1000).toISOString() }], 'oldest first, each at its earliest');
    assert.ok(Date.parse(rec.achievements[2].earned) > Date.now() - 60000, 'a time that cannot be right becomes now');
    [ws] = await web('/web/v1/players/nobody%20here');
    assert.strictEqual(ws, 404);
    [ws] = await web('/web/v1/players/%E0%A4%A');
    assert.strictEqual(ws, 404);

    // the host's carnage report at the end of a game: kills, medals and weapons on the service record, each game once
    assert.strictEqual(rec.career, null, 'no games uploaded yet');
    const report = (uniqueId, people, le = true) => {
        const chunk = (type, size, fill) => {
            const c = Buffer.alloc(size);
            c.write(le ? [...type].reverse().join('') : type, 0, 'latin1');
            if (le)
                c.writeInt32LE(size, 4);
            else
                c.writeInt32BE(size, 4);
            fill(c);
            return c;
        };
        const text = (c, at, s) => {
            const t = Buffer.from(s, 'utf16le');
            if (!le)
                t.swap16();
            t.copy(c, at);
        };
        const half = (c, at, v) => (le ? c.writeUInt16LE(v << 1 | 1, at) : c.writeUInt16BE(v << 1 | 1, at));
        const file = Buffer.concat([
            chunk('_blf', 48, () => {}),
            chunk('mpgd', 384, (c) => { c.writeBigUInt64LE(uniqueId, 13); text(c, 285, 'Guardian'); }),
            chunk('mpmo', 104, (c) => { text(c, 14, 'Team Slayer'); c[78] = 1; }),
            chunk('mppl', 0x11f0, (c) => people.forEach((x, i) => {
                const p = 16 + i * 0x11e;
                c[p] = 1;
                text(c, p + 10, x.name);
                if (le)
                    c.writeBigUInt64LE(BigInt('0x' + x.xuid), p + 10 + 0x40);
                else
                    c.writeBigUInt64BE(BigInt('0x' + x.xuid), p + 10 + 0x40);
                c[p + 0x11a] = i;
            })),
            chunk('_par', 16, (c) => c.writeInt32LE(3, 12)),
            chunk('mps1', 0x4190, (c) => people.forEach((x, i) => {
                const s = 16 + i * 0x418;
                half(c, s + 2 * 2, x.won ? 1 : 0);
                half(c, s + 8 * 2, x.kills);
                half(c, s + 10 * 2, x.deaths);
                half(c, s + 13 * 2, x.kills);
                half(c, s + (51 + 2) * 2, x.doubles); // a double kill
                c[s + 316 + 11 * 12] = 1; // battle rifle: kills, deaths, headshots
                half(c, s + 316 + 11 * 12 + 2, x.kills);
                half(c, s + 316 + 11 * 12 + 4, x.deaths);
                half(c, s + 316 + 11 * 12 + 10, 2);
            })),
            chunk('_eof', 17, () => {}),
        ]);
        const packed = require('zlib').deflateSync(file);
        const head = Buffer.alloc(12);
        head.writeInt32LE(packed.length + 12, 0);
        head.writeInt32LE(1, 4);
        head.writeInt32LE(file.length, 8);
        return Buffer.concat([head, packed]);
    };
    // as the game sends it: the one file of a form
    const upload = (bodyBytes) => {
        const form = Buffer.concat([Buffer.from('--BUNGIEr0x0rz\r\nContent-Disposition: form-data; name="upload"; ' +
            'filename="blob"\r\nContent-Type: application/x-halo3-multi\r\n\r\n', 'latin1'), bodyBytes,
            Buffer.from('\r\n--BUNGIEr0x0rz--\r\n', 'latin1')]);
        return rawStorage(Buffer.concat([Buffer.from('POST /upload_server/stats.ashx HTTP/1.0\r\n' +
            'Content-type: multipart/form-data; boundary=BUNGIEr0x0rz\r\n' +
            `Content-Length: ${form.length}\r\n\r\n`, 'latin1'), form]));
    };
    const pair = [{ name: a.name, xuid: a.xuid, won: true, kills: 12, deaths: 4, doubles: 2 },
        { name: b.name, xuid: b.xuid, won: false, kills: 4, deaths: 12, doubles: 0 }];
    assert.ok((await upload(report(0x1122334455667788n, pair))).endsWith('DONE'));
    assert.ok((await upload(report(0x1122334455667788n, pair))).endsWith('DONE'), 'the same game again');
    assert.ok((await upload(report(0x99n, [{ ...pair[0], name: 'Not Alpha' }]))).endsWith('DONE'), 'a name not its own');
    await new Promise((r) => setTimeout(r, 100));
    [ws, rec] = await web('/web/v1/players/' + encodeURIComponent(a.name));
    let career = rec.career;
    assert.deepStrictEqual([career.games, career.won, career.kills, career.deaths, career.bestSpree, career.headshots,
        career.medals], [1, 1, 12, 4, 12, 2, { 'multiple-kill-2': 2 }], JSON.stringify(career));
    assert.deepStrictEqual(career.weapons, [{ id: 11, kills: 12, deaths: 4, headshots: 2 }]);
    assert.deepStrictEqual(career.recent[0], { at: career.recent[0].at, map: 'Guardian', playlist: 'Team Slayer',
        ranked: true, teams: false, won: true, tied: false, place: 1, score: 0, kills: 12, deaths: 4, assists: 0, medals: 2 });
    // a port that keeps the console's memory sends it big-endian
    await upload(report(0x2233n, pair, false));
    await new Promise((r) => setTimeout(r, 100));
    [ws, rec] = await web('/web/v1/players/' + encodeURIComponent(b.name));
    career = rec.career;
    assert.deepStrictEqual([career.games, career.won, career.kills, career.deaths, career.medals, career.recent.length,
        career.recent[0].place], [2, 0, 8, 24, {}, 2, 2], JSON.stringify(career));
    assert.ok(!JSON.stringify(rec).includes(b.xuid), 'still no xuid on the website');

    // gamertags with a slur in them are refused, made-up letters and all, as a new account or a rename;
    // ordinary names that only look close are not
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: 'Big N4z1' });
    assert.deepStrictEqual([st, body.error], [400, 'invalid']);
    assert.match(body.detail, /isn't allowed/);
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: 'Nazir Spicy' });
    assert.strictEqual(st, 201, 'a real name that only looks close');
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: 'big nazi' }, c.token);
    assert.deepStrictEqual([st, body.error], [400, 'invalid'], 'a rename to a blocked name');
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: c.name }, c.token);
    assert.deepStrictEqual([st, body.gamertag], [200, c.name], 'the account keeps its name');

    // delete + unsupported routes
    [st, body] = await call('POST', `${T}/stats/read`, { xuids: [a.xuid], specs: [] }, a.token);
    assert.deepStrictEqual([st, body], [200, { views: [] }]);
    [st] = await call('GET', '/xlive/v1/messages', undefined, a.token);
    assert.strictEqual(st, 404);

    // friends: a request by gamertag, seen by the other player, accepted; never a 404 for a refusal
    const friends = async (who) => (await call('GET', '/xlive/v1/friends', undefined, who.token))[1];
    assert.deepStrictEqual(await friends(a), { friends: [], requests: [], sent: [] });
    [st, body] = await call('POST', '/xlive/v1/friends/request', { gamertag: 'nobody here' }, a.token);
    assert.deepStrictEqual([st, body.error], [422, 'unknown_player']);
    [st, body] = await call('POST', '/xlive/v1/friends/request', { gamertag: ' ALPHA one ' }, a.token);
    assert.deepStrictEqual([st, body.error], [422, 'self']);
    [st] = await call('POST', '/xlive/v1/friends/request', { gamertag: b.name });
    assert.strictEqual(st, 401);
    [st, body] = await call('POST', '/xlive/v1/friends/request', { gamertag: 'bravo TWO' }, a.token);
    assert.deepStrictEqual([st, body], [200, { status: 'requested', xuid: b.xuid, gamertag: b.name }]);
    await call('POST', '/xlive/v1/friends/request', { xuid: b.xuid }, a.token); // again: still one request
    assert.deepStrictEqual((await friends(a)).sent, [{ xuid: b.xuid, gamertag: b.name }]);
    assert.deepStrictEqual((await friends(b)).requests, [{ xuid: a.xuid, gamertag: a.name }]);
    [st, body] = await call('GET', '/xlive/v1/invites/poll', undefined, b.token);
    const stamp = body.friendsStamp;
    assert.ok(Number.isInteger(stamp) && stamp >= 0 && stamp < 2 ** 31);
    assert.deepStrictEqual([st, body],
        [200, { invites: [], requests: [{ xuid: a.xuid, gamertag: a.name }], friendsStamp: stamp }]);
    [st, body] = await call('POST', '/xlive/v1/friends/answer', { xuid: c.xuid, accepted: true }, b.token);
    assert.deepStrictEqual([st, body.error], [409, 'no_request']);
    [st, body] = await call('POST', '/xlive/v1/friends/answer', { xuid: a.xuid, accepted: true }, b.token);
    assert.deepStrictEqual([st, body.status], [200, 'friends']);
    // the two are in one lobby (session sid): withYou
    assert.deepStrictEqual(await friends(a),
        { friends: [{ xuid: b.xuid, gamertag: b.name, online: true, state: 'online', withYou: true,
            exp: 1, expPenalty: 1, highestSkill: 1 }], requests: [],
            sent: [] });
    for (const who of [a, b])
        assert.notStrictEqual((await call('GET', '/xlive/v1/invites/poll', undefined, who.token))[1].friendsStamp, stamp,
            'the poll tells both that their friends changed');
    assert.deepStrictEqual((await friends(b)).friends,
        [{ xuid: a.xuid, gamertag: a.name, online: true, state: 'online', withYou: true }]);
    // what a friend is doing, as their heartbeat says: one line of text, and a match's clock
    const beat = (who, activity) => call('POST', '/xlive/v1/players', { xuid: who.xuid, gamertag: who.name,
        machineId: who.machineId, macAddress: who.macHex, hostAddress: '127.0.0.1', port: 3074, activity }, who.token);
    [st] = await beat(a, { text: '  In the\nmenus  ' });
    assert.strictEqual(st, 200);
    let seen = (await friends(b)).friends[0];
    assert.deepStrictEqual([seen.activity, seen.matchSeconds], ['In the menus', undefined]);
    [st] = await beat(a, { text: 'FFA Slayer on Construct', matchSeconds: 264.6, look: '1ff546e26' });
    seen = (await friends(b)).friends[0];
    assert.strictEqual(seen.look, '1ff546e26');
    assert.deepStrictEqual([seen.activity, seen.matchSeconds >= 264 && seen.matchSeconds <= 266], ['FFA Slayer on Construct', true]);
    [st] = await beat(a, { text: 'x'.repeat(200), matchSeconds: -5, look: '<b>' });
    seen = (await friends(b)).friends[0];
    assert.strictEqual(seen.look, undefined, 'a look is letters and digits only');
    assert.deepStrictEqual([seen.activity.length, seen.matchSeconds], [48, undefined]);
    [st] = await beat(a, { text: 5 }); // not text: none
    assert.strictEqual((await friends(b)).friends[0].activity, undefined);
    [st] = await beat(a); // a game that sends none
    assert.strictEqual((await friends(b)).friends[0].activity, undefined);
    // a request declined, and two players asking each other
    await call('POST', '/xlive/v1/friends/request', { xuid: a.xuid }, c.token);
    [st, body] = await call('POST', '/xlive/v1/friends/answer', { xuid: c.xuid, accepted: false }, a.token);
    assert.deepStrictEqual([st, body.status], [200, 'declined']);
    assert.deepStrictEqual((await friends(c)).sent, []);
    await call('POST', '/xlive/v1/friends/request', { xuid: c.xuid }, b.token);
    [st, body] = await call('POST', '/xlive/v1/friends/request', { xuid: b.xuid }, c.token);
    assert.deepStrictEqual([st, body.status], [200, 'friends']);
    // c hosts session bsid, which b joined
    assert.deepStrictEqual((await friends(c)).friends,
        [{ xuid: b.xuid, gamertag: b.name, online: true, state: 'online', withYou: true,
            exp: 1, expPenalty: 1, highestSkill: 1 }]);

    // game invites: to friends only, delivered until answered, the newest from a player replacing the one before
    const lobby = { sessionId: sid, xnaddr: b64(36, 8), xnkey: b64(16, 10) };
    const invite = (from, to, session = lobby) => call('POST', '/xlive/v1/invites/send',
        { to: [to.xuid], titleId: '4D5307E6', sessionClass: 2, session }, from.token);
    [st, body] = await invite(a, c);
    assert.deepStrictEqual([st, body.error], [403, 'not_friends']);
    [st, body] = await invite(a, b, { sessionId: sid });
    assert.strictEqual(st, 400);
    await invite(a, b);
    [st, body] = await invite(a, b);
    assert.deepStrictEqual([st, body], [200, { sent: 1 }]);
    await invite(c, b);
    [st, body] = await call('GET', '/xlive/v1/invites/poll', undefined, b.token);
    assert.deepStrictEqual(body.invites.map((i) => [i.from, i.fromGamertag, i.sessionClass, i.session]),
        [[a.xuid, a.name, 2, lobby], [c.xuid, c.name, 2, lobby]]);
    assert.match(body.invites[0].id, /^[0-9a-f]{24}$/);
    [st] = await call('POST', '/xlive/v1/invites/ack', { id: body.invites[0].id, accepted: true }, b.token);
    assert.strictEqual(st, 200);
    [st, body] = await call('GET', '/xlive/v1/invites/poll', undefined, b.token);
    assert.deepStrictEqual(body.invites.map((i) => i.from), [c.xuid]);
    // a friend removed: both lists, and the invite they sent
    [st, body] = await call('POST', '/xlive/v1/friends/remove', { xuid: c.xuid }, b.token);
    assert.deepStrictEqual([st, body.status], [200, 'removed']);
    assert.deepStrictEqual((await friends(c)).friends, []);
    assert.deepStrictEqual((await call('GET', '/xlive/v1/invites/poll', undefined, b.token))[1].invites, []);
    assert.deepStrictEqual((await friends(b)).friends.map((f) => f.gamertag), [a.name]);

    [st] = await call('DELETE', `${T}/sessions/${sid}`, undefined, b.token);
    assert.strictEqual(st, 200);
    [st] = await call('GET', `${T}/sessions/${sid}`, undefined, a.token);
    assert.strictEqual(st, 404);
    [st] = await call('POST', '/xlive/v1/relay/ticket', {}, 'bogus');
    assert.strictEqual(st, 401);

    // a result that arrives after its session is gone still counts, also across a restart of the server
    const quit = await read(b.xuid);
    await write(a.token, b.xuid, 1, 0, 1, 1);
    const stayed = [{ ...quit[0], 4: 2, 5: 0, 12: 2, 14: 2, 8: 1700000001 }, { 4: 1, 2: 2, 1: 2, 3: 2 }, null];
    assert.deepStrictEqual(await read(b.xuid), stayed, 'after the session was deleted');
    await write(b.token, a.xuid, 0, 1, 0, 0); // a's match starts
    await new Promise((r) => setTimeout(r, 1300));
    const stopped = new Promise((r) => server.once('exit', r));
    server.kill();
    await stopped;
    // while it is stopped, the owner renames an account and locks the name (deploy/rename-account.js)
    require('child_process').execFileSync(process.execPath, [path.join(__dirname, '..', 'deploy', 'rename-account.js'),
        path.join(dir, 'data'), c.name, 'Lost To A Bot'], { stdio: 'ignore' });
    { // b's account as one made before the server kept which game each player uses (no "port")
        const f = path.join(dir, 'data', 'accounts.json'), list = JSON.parse(fs.readFileSync(f, 'utf8'));
        delete list.find((x) => x.xuid === b.xuid).port;
        fs.writeFileSync(f, JSON.stringify(list));
    }
    server = start();
    await new Promise((r) => setTimeout(r, 600));
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: c.name }, c.token);
    assert.deepStrictEqual([st, body.xuid, body.gamertag], [200, c.xuid, 'Lost To A Bot'], 'the game sends the old name back');
    [st, body] = await call('POST', '/xlive/v1/accounts', { gamertag: 'Something Nicer' }, c.token);
    assert.deepStrictEqual([st, body.gamertag], [200, 'Lost To A Bot'], 'a locked name stays');
    assert.deepStrictEqual(await read(b.xuid), stayed, 'kept across a restart');
    [ws, rec] = await web('/web/v1/players/' + encodeURIComponent(b.name));
    assert.deepStrictEqual(rec.achievements.map((x) => x.id), [9, 6, 12], 'achievements kept across a restart');
    assert.deepStrictEqual([rec.career.games, rec.career.kills], [2, 8], 'the career kept across a restart');
    assert.deepStrictEqual((await friends(b)).friends, [{ xuid: a.xuid, gamertag: a.name, online: false, state: 'offline' }],
        'friends are kept across a restart (nobody has signed in again yet)');
    assert.deepStrictEqual((await read(a.xuid))[0], { 4: 0, 5: 1, 7: 1, 13: 1, 12: 0, 14: 0, 6: 1700000000, 8: 1700000000 });
    for (const t of [a.token, b.token])
        [st] = await write(t, a.xuid, 1, 0, 1, 1); // and ends after the restart
    assert.strictEqual(st, 200);
    assert.deepStrictEqual((await read(a.xuid))[0], { 4: 1, 5: 0, 7: 1, 13: 1, 12: 1, 14: 1, 6: 1700000000, 8: 1700000001 });
    [st] = await write(a.token, a.xuid, 1, 0, 1, 1);
    [st] = await call('POST', `${T}/sessions/0000000000000001/stats`, { xuid: a.xuid, views: [] }, a.token);
    assert.strictEqual(st, 404, 'a session nobody was in');

    // cross-play: Halo 3 Online's game names itself (X-Halo3-Client); another port's sends nothing. Games meet when
    // they can play together; another port's game never meets Halo 3 Online's bots, and can't take a match from a
    // host that is still there
    {
        const ours1 = { 'X-Halo3-Client': 'halo3online/0.14.0; net=1' }, ours2 = { 'X-Halo3-Client': 'halo3online/0.15.0; net=2' };
        const mk = async (name, n, hdr) => {
            const who = console_(name, n);
            const [cs, made] = await call('POST', '/xlive/v1/accounts', { gamertag: name }, undefined, hdr);
            assert.strictEqual(cs, 201);
            Object.assign(who, { xuid: made.xuid, token: made.token, hdr });
            const [ps] = await call('POST', '/xlive/v1/players', { xuid: who.xuid, gamertag: name, machineId: who.machineId,
                macAddress: who.macHex, hostAddress: '127.0.0.1', port: 3074, newInstance: true }, who.token, hdr);
            assert.strictEqual(ps, 200);
            return who;
        };
        const host = await mk('Online Host', 21, ours1), mate = await mk('Online Mate', 22, ours1);
        const newer = await mk('Online Newer', 23, ours2), other = await mk('Other Port', 24, {});
        const xsid = '5C0FFEE0DEADBEEF';
        [st] = await call('POST', `${T}/sessions`, { sessionId: xsid, flags: 0x3b, hostXuid: host.xuid,
            hostAddress: '127.0.0.1', macAddress: host.macHex, port: 3074, xnaddr: b64(36, 3), xnkey: b64(16, 4),
            publicSlots: 8, privateSlots: 0, properties: [{ id: '10000015', type: 'int32', value: 150 }], contexts: ctxs },
            host.token, ours1);
        assert.strictEqual(st, 200);
        [st] = await call('POST', `${T}/sessions/${xsid}/modify`, { qosEnabled: true }, host.token, ours1);
        const finds = async (who) => (await call('POST', `${T}/sessions/search`, { procedureIndex: 0, maxResults: 50,
            numUsers: 1, excludeXuid: who.xuid, properties: [{ id: '10000015', type: 'int32', value: 150 }], contexts: ctxs },
            who.token, who.hdr))[1].sessions.length;
        assert.deepStrictEqual([await finds(mate), await finds(other), await finds(newer)], [1, 1, 0],
            'ours and another port meet; a different net of ours does not');
        [st] = await call('POST', `${T}/sessions/${xsid}/bots`, { count: 3 }, host.token, ours1);
        assert.strictEqual(st, 200);
        assert.deepStrictEqual([await finds(mate), await finds(other)], [1, 0], 'bots: another port passes it by');
        [st] = await call('POST', `${T}/sessions/${xsid}/bots`, { count: 3 }, other.token);
        assert.strictEqual(st, 403, 'only the host reports bots');
        [st] = await call('POST', `${T}/sessions/${xsid}/bots`, { count: 0 }, host.token, ours1);
        assert.strictEqual(await finds(other), 1);
        [st, body] = await call('POST', '/xlive/v1/players/ports', { xuids: [other.xuid, mate.xuid, '0009B07000000501', a.xuid] },
            host.token, ours1);
        assert.deepStrictEqual(body.ports, { [other.xuid]: 'other', [mate.xuid]: 'halo3online', '0009B07000000501': 'unknown',
            [a.xuid]: 'other' }, 'an account made without saying which game is another port');
        [st] = await call('POST', `${T}/sessions/${xsid}/join`, { players: [{ xuid: other.xuid, private: false }] }, other.token);
        assert.strictEqual(st, 200);
        [st] = await call('POST', `${T}/sessions/${xsid}/migrate`, { hostXuid: other.xuid, hostAddress: '127.0.0.1',
            macAddress: other.macHex, port: 3074, xnaddr: b64(36, 5), xnkey: b64(16, 6) }, other.token);
        assert.strictEqual(st, 409, "another port's game can't take the match from a host who is there");
        [st] = await call('POST', `${T}/sessions/${xsid}/migrate`, { hostXuid: mate.xuid, hostAddress: '127.0.0.1',
            macAddress: mate.macHex, port: 3074, xnaddr: b64(36, 5), xnkey: b64(16, 6) }, host.token, ours1);
        assert.strictEqual(st, 200, 'the host hands its match on');

        // a game from before cross-play names nothing: its matches move host as they always did, also from a player
        // whose account is older than cross-play (b) to one made since (oldMate)
        const oldMate = await mk('Old Mate', 26, {});
        [st] = await call('POST', '/xlive/v1/players', { xuid: b.xuid, gamertag: b.name, machineId: b.machineId,
            macAddress: b.macHex, hostAddress: '127.0.0.1', port: 3074, newInstance: true }, b.token);
        assert.strictEqual(st, 200);
        const osid = '5C0FFEE0DEADBEF0';
        [st] = await call('POST', `${T}/sessions`, { sessionId: osid, flags: 0x3b, hostXuid: b.xuid,
            hostAddress: '127.0.0.1', macAddress: b.macHex, port: 3074, xnaddr: b64(36, 7), xnkey: b64(16, 8),
            publicSlots: 8, privateSlots: 0, properties: [], contexts: ctxs }, b.token);
        assert.strictEqual(st, 200);
        [st] = await call('POST', `${T}/sessions/${osid}/join`, { players: [{ xuid: oldMate.xuid, private: false }] }, oldMate.token);
        assert.strictEqual(st, 200);
        [st] = await call('POST', `${T}/sessions/${osid}/migrate`, { hostXuid: oldMate.xuid, hostAddress: '127.0.0.1',
            macAddress: oldMate.macHex, port: 3074, xnaddr: b64(36, 9), xnkey: b64(16, 10) }, oldMate.token);
        assert.strictEqual(st, 200, 'a match of the old game moves host as before');
    }

    // skill: a ranked match on playlist view 4 (XLAST index 1), a on team 0 beats c on team 1; the server works out
    // their TrueSkill and the game reads it from view 0xFFFF0002, columns 63 (mu) and 64 (sigma), as doubles
    const ssid = '5C0FFEE000000042';
    [st] = await call('POST', `${T}/sessions`, { sessionId: ssid, flags: 0x3b, hostAddress: '127.0.0.1',
        macAddress: a.macHex, port: 3074, xnaddr: b64(36, 3), xnkey: b64(16, 4), publicSlots: 4, privateSlots: 0,
        properties: props, contexts: ctxs }, a.token);
    assert.strictEqual(st, 200);
    [st] = await call('POST', `${T}/sessions/${ssid}/join`, { players: [{ xuid: a.xuid }, { xuid: c.xuid }] }, a.token);
    assert.strictEqual(st, 200);
    const rankedWrite = (token, xuid, team, place, completed, view = 4, weight = 100) => call('POST', `${T}/sessions/${ssid}/stats`, { xuid,
        flush: false, views: [
            { viewId: 4294901760, properties: [int('1000800A', place), int('1000800B', team), int('1000800D', weight)] },
            { viewId: view, properties: [int('10000016', 1), int('10000003', 1), int('10000004', completed)] },
            { viewId: 1, properties: [int('10000009', 1), int('1000000A', completed)] }] }, token);
    const skillOf = async (xuid) => (await read(xuid))[2];
    const played = async (aPlace, cPlace, view = 4, wait = 3500, weight = 100) => {
        for (const t of [a.token, c.token]) {
            await rankedWrite(t, a.xuid, 0, 0, 0, view, weight);
            await rankedWrite(t, c.xuid, 1, 0, 0, view, weight);
        }
        [st] = await call('POST', `${T}/sessions/${ssid}/stats`, { xuid: '0000000000000000', views: [{ viewId: 4294901760,
            properties: [int('10008010', 10), { id: '3000800E', type: 'double', value: 0.5 },
                { id: '3000800F', type: 'double', value: 0.01 }] }] }, a.token);
        assert.strictEqual(st, 200);
        for (const t of [a.token, c.token]) {
            await rankedWrite(t, a.xuid, 0, aPlace, 1, view, weight);
            if (cPlace !== null)
                await rankedWrite(t, c.xuid, 1, cPlace, 1, view, weight);
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
    };
    assert.strictEqual(await skillOf(a.xuid), null, 'no rating before a ranked match');
    await played(1, 0);
    const aSkill = await skillOf(a.xuid), cSkill = await skillOf(c.xuid);
    assert.ok(aSkill[63] > 3.1 && aSkill[64] < 1 && cSkill[63] < 2.9 && cSkill[64] < 1, JSON.stringify([aSkill, cSkill]));
    assert.ok(Math.abs(aSkill[63] - 3 - (3 - cSkill[63])) < 1e-6, 'a two-player match moves both the same way');
    [st, body] = await call('POST', `${T}/stats/read`, { xuids: [a.xuid], specs: [{ viewId: 4294901762,
        columnIds: [63, 64] }] }, c.token);
    assert.deepStrictEqual(body.views[0].rows[0].columns.map((x) => x.type), [3, 3], 'sent as doubles');
    await played(1, null, 4, 0); // c leaves before the end: a loss for c (read at once: rated with what has come)
    const aSkill2 = await skillOf(a.xuid), cSkill2 = await skillOf(c.xuid);
    assert.ok(aSkill2[63] > aSkill[63] && cSkill2[63] < cSkill[63], JSON.stringify([aSkill2, cSkill2]));
    // XLAST index 30 (Team Swat) writes playlist view 0x17 and reads its rating from 0xFFFF001F, not 0xFFFF0015
    await played(1, 0, 0x17);
    [st, body] = await call('POST', `${T}/stats/read`, { xuids: [a.xuid], specs: [{ viewId: 0xFFFF001F, columnIds: [63] },
        { viewId: 0xFFFF0015, columnIds: [63] }] }, a.token);
    assert.ok(body.views[0].rows.length === 1 && body.views[1].rows.length === 0, JSON.stringify(body));
    assert.ok(Math.abs(body.views[0].rows[0].columns[0].value - aSkill[63]) < 1e-9, 'a fresh rating per playlist');

    // an update weight of 50 takes half the full update in precision and precision × mean (Herbrich's partial update):
    // the same first match on XLAST index 2 (view 5, rating 0xFFFF0003) at weight 50, against a's full update above
    await played(1, 0, 5, 0, 50);
    [st, body] = await call('POST', `${T}/stats/read`, { xuids: [a.xuid], specs: [{ viewId: 0xFFFF0003, columnIds: [63, 64] }] },
        a.token);
    const [halfMu, halfSigma] = body.views[0].rows[0].columns.map((x) => x.value);
    const pi0 = 1 / (1 + 0.01 * 0.01), pi1 = 1 / (aSkill[64] * aSkill[64]);
    const pi = pi0 + 0.5 * (pi1 - pi0), tau = 3 * pi0 + 0.5 * (aSkill[63] * pi1 - 3 * pi0);
    assert.ok(Math.abs(halfMu - tau / pi) < 1e-9 && Math.abs(halfSigma - Math.sqrt(1 / pi)) < 1e-9,
        JSON.stringify([halfMu, halfSigma, tau / pi, Math.sqrt(1 / pi)]));

    // quitting is a loss whichever team won: a and b on team 0 beat c on team 1, but b leaves before the end. a wins,
    // and b loses at least what c does (more here: b's team was the bigger one, so its loss is the bigger upset). A
    // quitter used to be a one-player side tied with c, and gained a lot.
    [st] = await call('POST', `${T}/sessions/${ssid}/join`, { players: [{ xuid: b.xuid }] }, a.token);
    assert.strictEqual(st, 200);
    for (const t of [a.token, b.token, c.token]) {
        await rankedWrite(t, a.xuid, 0, 0, 0, 6);
        await rankedWrite(t, b.xuid, 0, 0, 0, 6);
        await rankedWrite(t, c.xuid, 1, 0, 0, 6);
    }
    for (const t of [a.token, c.token]) {
        await rankedWrite(t, a.xuid, 0, 1, 1, 6);
        await rankedWrite(t, c.xuid, 1, 0, 1, 6);
    }
    [st, body] = await call('POST', `${T}/stats/read`, { xuids: [a.xuid, b.xuid, c.xuid],
        specs: [{ viewId: 0xFFFF0004, columnIds: [63] }] }, a.token);
    const quitMu = Object.fromEntries(body.views[0].rows.map((r) => [r.xuid, r.columns[0].value]));
    assert.ok(quitMu[a.xuid] > 3 && quitMu[c.xuid] < 3 && quitMu[b.xuid] <= quitMu[c.xuid],
        JSON.stringify(quitMu));

    // File Share: a uploads a game type and a screenshot to its share (the game's own compressed BLF files), b looks
    // through a's share and downloads them, nobody but a can change it, and what isn't a sound file is turned down
    {
        for (const who of [a, b])
            assert.strictEqual((await call('POST', '/xlive/v1/players', { xuid: who.xuid, gamertag: who.name,
                machineId: who.machineId, macAddress: who.macHex, hostAddress: '127.0.0.1', port: 3074 }, who.token))[0], 200);
        const gameApi = (request) => new Promise((resolve) => {
            const s = net.connect(STORAGE, '127.0.0.1', () => s.write(request));
            let data = Buffer.alloc(0);
            s.on('data', (d) => (data = Buffer.concat([data, d])));
            s.on('end', () => {
                const split = data.indexOf('\r\n\r\n');
                resolve({ status: +data.toString('latin1', 9, 12), body: data.subarray(split + 4) });
            });
        });
        const get = (url, extra = '') => gameApi(`GET ${url} HTTP/1.0\r\n${extra}\r\n`);
        const lx = (who) => who.xuid.toLowerCase();
        const catalog = async (who, owner) => (await get(`/gameapi/FilesGetCatalog.ashx?userId=${lx(who)}&shareId=${lx(owner)}` +
            '&locale=en')).body.toString('utf8');
        const chunk = (type, payload, major = 1) => {
            const h = Buffer.alloc(12);
            h.writeUInt32LE(type.split('').reduce((v, ch) => v * 256 + ch.charCodeAt(0), 0), 0);
            h.writeUInt32LE(12 + payload.length, 4);
            h.writeInt16LE(major, 8);
            h.writeInt16LE(1, 10);
            return Buffer.concat([h, payload]);
        };
        // a content file as the game uploads it: _blf, chdr (s_saved_game_item_metadata_packed), content, _eof
        const shareFile = ({ fileType, fullSize, name, description, content, bom = -2 }) => {
            const start = Buffer.alloc(0x24);
            start.writeInt16LE(bom, 0);
            const m = Buffer.alloc(0xf8);
            m.writeBigUInt64LE(0x1234567890ABCDEFn, 0);
            m.write(name, 0x08, 'utf16le');
            m.write(description, 0x28, 'utf8');
            m.write(a.name, 0xa8, 'latin1');
            m.writeInt32LE(fileType, 0xb8);
            m[0xbc] = 1;
            m.writeBigInt64LE(BigInt('0x' + a.xuid), 0xc0);
            m.writeBigUInt64LE(BigInt(fullSize), 0xc8);
            m.writeBigInt64LE(1796601600n, 0xd0);
            for (const [off, v] of [[0xdc, -1], [0xe0, 30], [0xe4, 2], [0xe8, -1]])
                m.writeInt32LE(v, off);
            const body = Buffer.concat([chunk('_blf', start), chunk('chdr', Buffer.concat([Buffer.alloc(4), m]), 9), content]);
            const eof = chunk('_eof', Buffer.alloc(5));
            eof.writeUInt32LE(body.length, 12); // the game writes the length before the footer
            return Buffer.concat([body, eof]);
        };
        const newUpload = async (who, owner, slot, fileType, file, fullSize) => get('/gameapi/FilesNewUpload.ashx?' +
            `userId=${lx(who)}&shareId=${lx(owner)}&slot=${slot}&uniqueId=1234567890abcdef&fileType=${fileType}` +
            `&uncompressedSize=${fullSize}&compressedSize=${file.length}`);
        const upload = (who, serverId, slot, file) => {
            const pre = Buffer.from('--BUNGIEr0x0rz\r\nContent-Disposition: form-data; name="upload"; ' +
                'filename="00000000000000aa.blf"\r\nContent-Type: application/x-halo3sharedfile\r\n\r\n');
            const post = Buffer.from('\r\n--BUNGIEr0x0rz--\r\n');
            return gameApi(Buffer.concat([Buffer.from('POST /gameapi/FilesUpload.ashx HTTP/1.0\r\nContent-type: multipart/' +
                `form-data; boundary=BUNGIEr0x0rz\r\nContent-Length: ${pre.length + file.length + post.length}\r\n` +
                `serverId: "${serverId}"\r\nuserID: "${lx(who)}"\r\nshareID: "${lx(who)}"\r\nslot: "${slot}"\r\n\r\n`),
                pre, file, post]));
        };
        const slayer = { fileType: 2, fullSize: 1400, name: 'Swords', description: 'Swords only',
            content: chunk('mpvr', Buffer.alloc(956 - 12)) };
        const jpeg = require('crypto').randomBytes(9000);
        const scnd = chunk('scnd', jpeg);
        const cmpHead = Buffer.alloc(5);
        cmpHead.writeUInt32LE(scnd.length, 1);
        const shot = { fileType: 13, fullSize: 9500, name: 'Pit view', description: '',
            content: chunk('_cmp', Buffer.concat([cmpHead, zlib.deflateSync(scnd)])) };

        let cat = await catalog(a, a);
        assert.ok(cat.startsWith('QuotaBytes: 26214400\r\nQuotaSlots: 6\r\nSlotCount: 6\r\nVisibleSlots: 6\r\n' +
            'SubscriptionHash: 0\r\nMessage: \r\nStartSlot: 0\r\n  Guid: \r\n  State: Empty\r\nEndSlot\r\n'), cat);
        assert.strictEqual((await get(`/gameapi/FilesGetCatalog.ashx?userId=0009000000000077&shareId=${lx(a)}`)).status,
            404, 'only players signed in here');
        const film = shareFile({ ...slayer, fileType: 11 });
        assert.strictEqual((await newUpload(a, a, 0, 11, film, 1400)).status, 400, 'no films');
        let r = await newUpload(b, a, 0, 2, shareFile(slayer), 1400);
        assert.strictEqual(r.status, 400, "only the owner uploads to a share");

        // a file in the 360's byte order is turned down and frees its slot
        const swapped = shareFile({ ...slayer, bom: 0x0201 });
        r = await newUpload(a, a, 0, 2, swapped, 1400);
        assert.ok(r.status === 200 && /^[0-9A-F]{16}$/.test(r.body.toString()), r.body.toString());
        assert.strictEqual((await upload(a, r.body.toString(), 0, swapped)).status, 400);
        assert.ok((await catalog(a, a)).includes('StartSlot: 0\r\n  Guid: \r\n  State: Empty'), 'slot freed');

        const files = [];
        for (const [slot, spec] of [[0, slayer], [3, shot]]) {
            // the game sends its upload file zero-padded to a 4 KB boundary; the server keeps the file up to its _eof
            const file = shareFile(spec), sent = Buffer.concat([file, Buffer.alloc((4096 - file.length % 4096) % 4096)]);
            r = await newUpload(a, a, slot, spec.fileType, sent, spec.fullSize);
            const serverId = r.body.toString();
            assert.ok(/^[0-9A-F]{16}$/.test(serverId), serverId);
            assert.ok((await catalog(a, a)).includes(`StartSlot: ${slot}\r\n  Guid: ${serverId}\r\n  State: Partial\r\n` +
                `  SizeBytes: ${spec.fullSize}\r\n`));
            assert.strictEqual((await get(`/gameapi/FilesGetUploadProgress.ashx?userId=${lx(a)}&shareId=${lx(a)}` +
                `&slot=${slot}&serverId=${serverId}`)).body.toString(), '0', 'uploads always resume from the start');
            r = await upload(a, serverId, slot, sent);
            assert.strictEqual(r.status, 200);
            files.push({ slot, serverId, file });
        }
        cat = await catalog(b, a);
        assert.ok(cat.includes(`StartSlot: 0\r\n  Guid: ${files[0].serverId}\r\n  State: Ready\r\n  Name: Swords\r\n` +
            `  Description: Swords only\r\n  Author: Alpha One\r\n  AuthorXuid: ${BigInt('0x' + a.xuid)}\r\n` +
            '  AuthorXuidIsOnline: 1\r\n  SizeBytes: 1400\r\n  FileType: GameVariantSlayer\r\n' +
            '  SecondsPast19700101: 1796601600\r\n  LengthSeconds: 0\r\n  CampaignID: -1\r\n  MapID: 30\r\n' +
            '  GameEngineType: 2\r\n  CampaignDifficulty: -1\r\n  GameID: 0\r\nEndSlot\r\n'), cat);
        assert.ok(cat.includes('  FileType: Screenshot\r\n'), cat);

        // b downloads both: staged, then fetched whole (the screenshot viewer sends no headers), then resumed part way
        for (const f of files) {
            r = await get(`/gameapi/FilesStageForDownload.ashx?userId=${lx(b)}&shareId=${lx(a)}&slot=${f.slot}` +
                `&serverId=${f.serverId}&startPosition=0&fromAutoQueue=0&preview=0`);
            const staged = r.body.toString();
            const url = /^Size: (\d+)\r\nFullSize: (\d+)\r\nInitialUrl: (\S+)\r\n$/.exec(staged);
            assert.ok(url && +url[1] === f.file.length, staged);
            r = await get(url[3]);
            assert.ok(r.status === 200 && r.body.equals(f.file), 'the stored bytes come back as uploaded');
        }
        const headers = (start) => `serverId: "${files[1].serverId}"\r\nuserID: "${lx(b)}"\r\nshareID: "${lx(a)}"\r\n` +
            `slot: "3"\r\nstartPosition: "${start}"\r\n`;
        r = await get('/gameapi/FilesResumeDownload.ashx', headers(4096));
        assert.ok(r.status === 200 && r.body.equals(files[1].file.subarray(4096)), 'a resumed download sends the rest');

        // a description can't add lines of its own to the catalogue
        const sneaky = shareFile({ ...slayer, description: 'x\r\nSlotCount: 99' });
        r = await newUpload(a, a, 1, 2, sneaky, 1400);
        assert.strictEqual((await upload(a, r.body.toString(), 1, sneaky)).status, 200);
        cat = await catalog(b, a);
        assert.ok(cat.includes('  Description: x  SlotCount: 99\r\n') && !cat.includes('\r\nSlotCount: 99'), cat);

        // only the owner deletes
        await get(`/gameapi/FilesDelete.ashx?userId=${lx(b)}&shareId=${lx(a)}&slot=0&serverId=${files[0].serverId}`);
        assert.ok((await catalog(a, a)).includes(`  Guid: ${files[0].serverId}\r\n  State: Ready`));
        r = await get(`/gameapi/FilesDelete.ashx?userId=${lx(a)}&shareId=${lx(a)}&slot=0&serverId=${files[0].serverId}`);
        assert.strictEqual(r.status, 200);
        assert.ok((await catalog(a, a)).includes('StartSlot: 0\r\n  Guid: \r\n  State: Empty'));
        r = await get(`/gameapi/FilesStageForDownload.ashx?userId=${lx(b)}&shareId=${lx(a)}&slot=0` +
            `&serverId=${files[0].serverId}&startPosition=0&fromAutoQueue=0&preview=0`);
        assert.strictEqual(r.status, 400, 'a deleted file is gone');
    }

    // opt-in community bot telemetry (Tier 1 summaries + Tier 2 gzipped BREC recordings)
    [st] = await call('POST', '/xlive/v1/bots/telemetry', { version: 1, mapId: 380, engine: 2, durationSec: 300 });
    assert.strictEqual(st, 401, 'bot telemetry requires auth');
    [st] = await call('POST', '/xlive/v1/bots/telemetry', { version: 1, mapId: 380, engine: 2, durationSec: 20 }, a.token);
    assert.strictEqual(st, 400, 'rejects short match (<60s)');
    [st, body] = await call('POST', '/xlive/v1/bots/telemetry', {
        version: 1, mapId: 380, layoutHash: 123456, engine: 2, durationSec: 420, teamGame: true, authority: true,
        players: 8, humans: 2, bots: 6, trueskill: { highestSkill: 50, effectiveSkill: 50 },
        combat: { kills: 18, deaths: 9, assists: 4, distBuckets: [12, 40, 31, 10], zoomPct: 24, disengageShield: 0.28 },
        topNodes: [{ id: 42, x: 1.5, y: -2.0, z: 0.5, visits: 11, dwell: 18, kills: 5, deaths: 1 }],
        usedLinks: [{ from: 42, to: 43, uses: 4, jumped: 1, added: 1 }],
        hotspots: { falls: [[3.2, -4.1, -1.0, 2]], stuck: [[0.5, 1.0, 0.2, 3]], flips: [], doubts: [[10, 11, 2]] },
    }, a.token);
    assert.strictEqual(st, 200, JSON.stringify(body));
    assert.strictEqual(body.ok, true);
    const sumFile = path.join(dir, 'data', 'bot_telemetry', 'summaries', 'm380_e2.ndjson');
    const savedLine = JSON.parse(fs.readFileSync(sumFile, 'utf8').trim());
    assert.strictEqual(savedLine.mapId, 380);
    assert.ok(savedLine.playerHash && savedLine.playerHash.length === 16 && !JSON.stringify(savedLine).includes(a.xuid));
    assert.ok(savedLine.trueskill.bestMu > 3.1 && savedLine.trueskill.highestSkill !== 50, 'server-stamped TrueSkill ignores forged client skill');
    [st] = await call('POST', '/xlive/v1/bots/telemetry', { version: 1, mapId: 380, engine: 2, durationSec: 300 }, a.token);
    assert.strictEqual(st, 429, 'telemetry rate limited');

    // Tier 2: valid gzipped BREC recording, invalid non-BREC payload, and >1.5 MB cap
    const brec = Buffer.alloc(64);
    brec.writeUInt32LE(0x43455242, 0); // "BREC"
    brec.writeUInt16LE(1, 4);          // version 1
    brec.writeUInt16LE(44, 6);         // header_size
    brec.writeInt32LE(380, 8);         // map_id (The Pit)
    brec.writeUInt32LE(123456, 12);    // layout
    brec.writeInt32LE(1, 16);          // engine (CTF)
    brec.writeInt32LE(1700000000, 20); // started
    brec.writeUInt16LE(0, 24);         // chunk
    brec.writeUInt8(1, 26);            // team_game
    brec.writeUInt8(1, 27);            // authority
    brec.writeUInt32LE(20, 32);        // bytes
    const gzBrec = zlib.gzipSync(brec);
    [st, body] = await callRaw('POST', '/xlive/v1/bots/recordings', zlib.gzipSync(Buffer.from('NOPE_NOT_A_BREC_HEADER_AT_ALL_01234567890123456789')),
        a.token, { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip' });
    assert.strictEqual(st, 400, 'rejects non-BREC gzipped payload');
    [st, body] = await callRaw('POST', '/xlive/v1/bots/recordings', gzBrec, a.token,
        { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip', 'X-Bot-Duration': '420' });
    assert.strictEqual(st, 200, JSON.stringify(body));
    assert.strictEqual(body.ok, true);
    const recDir = path.join(dir, 'data', 'bot_telemetry', 'recordings');
    const recFiles = fs.readdirSync(recDir).filter((f) => f.endsWith('.rec.gz'));
    assert.strictEqual(recFiles.length, 1);
    const meta = JSON.parse(fs.readFileSync(path.join(recDir, recFiles[0].replace(/\.rec\.gz$/, '.meta.json')), 'utf8'));
    assert.strictEqual(meta.mapId, 380);
    assert.strictEqual(meta.engine, 1);
    assert.strictEqual(meta.durationSec, 420);
    assert.ok(meta.trueskill.bestMu > 3.1);
    assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(recDir, recFiles[0]))).equals(brec));
    await new Promise((resolve) => setTimeout(resolve, 300));
    [st] = await callRaw('POST', '/xlive/v1/bots/recordings', Buffer.alloc(1600000, 0x41), a.token,
        { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip' });
    assert.strictEqual(st, 413, 'rejects recording over 1.5 MB');

    // high-skill matchmaking: title storage widens ranked maximum_skill_level_match_delta from 10 to 50 and strips
    // matchmaking_hopper_011.bin from manifest_001.bin so clients do not reject the widened file against the old hash
    {
        const rawStorageBytes = (req) => new Promise((resolve, reject) => {
            const s = net.connect(STORAGE, '127.0.0.1', () => s.write(req));
            const chunks = [];
            s.on('data', (c) => chunks.push(c));
            s.on('end', () => {
                const full = Buffer.concat(chunks);
                const sep = full.indexOf('\r\n\r\n');
                resolve({ head: full.subarray(0, sep).toString('latin1'), body: full.subarray(sep + 4) });
            });
            s.on('error', reject);
        });
        // fetch manifest first (as the game does)
        const man = await rawStorageBytes('GET /storage/title/tracked/11855/default_hoppers/manifest_001.bin HTTP/1.0\r\n\r\n');
        assert.ok(man.head.startsWith('HTTP/1.1 200'), man.head);
        assert.strictEqual(man.body.subarray(48, 52).toString('latin1'), 'onfm');
        assert.strictEqual(man.body.readInt32BE(60), 1, 'matchmaking_hopper_011.bin stripped from manifest');
        const remainingPath = man.body.subarray(64, 144).toString('latin1').replace(/\0.*$/, '');
        assert.strictEqual(remainingPath, '/default_hoppers/network_configuration_125.bin');

        const hop = await rawStorageBytes('GET /storage/title/tracked/11855/default_hoppers/matchmaking_hopper_011.bin HTTP/1.0\r\n\r\n');
        assert.ok(hop.head.startsWith('HTTP/1.1 200'), hop.head);
        const expected = buildTestHopperBlf(50, 10);
        assert.deepStrictEqual(hop.body, expected, 'ranked hopper deltas widened to 50; social hopper & all other bits untouched');
    }

    // high-skill matchmaking search: a skill 48 player searching against lower-skill and equal-skill sessions prefers
    // in-range / closer-skill lobbies first, still receives distant-skill lobbies so widening never dead-ends, and
    // prefers fuller lobbies within the same skill band (and works cleanly with bot-backfilled lobbies)
    {
        const ours = { 'X-Halo3-Client': 'halo3online/0.14.0; net=1' };
        const mkPlayer = async (name, n) => {
            const who = console_(name, n);
            const [cs, made] = await call('POST', '/xlive/v1/accounts', { gamertag: name }, undefined, ours);
            assert.strictEqual(cs, 201);
            Object.assign(who, { xuid: made.xuid, token: made.token });
            const [ps] = await call('POST', '/xlive/v1/players', { xuid: who.xuid, gamertag: name, machineId: who.machineId,
                macAddress: who.macHex, hostAddress: '127.0.0.1', port: 3074, newInstance: true }, who.token, ours);
            assert.strictEqual(ps, 200);
            return who;
        };
        const steven = await mkPlayer('Steven Reed', 41);
        const hLow = await mkPlayer('Skill12 Host', 42);
        const hMid = await mkPlayer('Skill30 Host', 43);
        const hHigh = await mkPlayer('Skill44 Host', 44);
        const hHighFull = await mkPlayer('Skill43 Full', 45);

        const mkLobby = async (sid, host, skill, extraPlayers = []) => {
            const lProps = [
                int('10000015', 160), // hopper 160
                int('1000002B', skill), // min adjusted skill
                int('1000002C', skill), // max skill
                int('1000002D', skill), // avg skill
            ];
            let [s0] = await call('POST', `${T}/sessions`, { sessionId: sid, flags: 0x3b, hostXuid: host.xuid,
                hostAddress: '127.0.0.1', macAddress: host.macHex, port: 3074, xnaddr: b64(36, 10), xnkey: b64(16, 11),
                publicSlots: 8, privateSlots: 0, properties: lProps, contexts: ctxs }, host.token, ours);
            assert.strictEqual(s0, 200);
            [s0] = await call('POST', `${T}/sessions/${sid}/modify`, { qosEnabled: true }, host.token, ours);
            assert.strictEqual(s0, 200);
            if (extraPlayers.length) {
                [s0] = await call('POST', `${T}/sessions/${sid}/join`, {
                    players: extraPlayers.map((p) => ({ xuid: p.xuid, private: false })),
                }, host.token, ours);
                assert.strictEqual(s0, 200);
            }
        };
        const sidLow = '5C0FFEE000000112';
        const sidMid = '5C0FFEE000000130';
        const sidHigh = '5C0FFEE000000144';
        const sidHighFull = '5C0FFEE000000143';
        await mkLobby(sidLow, hLow, 12, [a, b]); // 3 players, far skill
        await mkLobby(sidMid, hMid, 30);         // 1 player, mid skill
        await mkLobby(sidHigh, hHigh, 44);       // 1 player, high skill
        await mkLobby(sidHighFull, hHighFull, 43, [c]); // 2 players, high skill (same band as 44)

        // Narrow query from skill 48 (range 38..50, avg 46..50): in-range fuller lobby first, then in-range smaller
        // lobby, then mid-skill lobby, then low-skill lobby (never drops lower-skill lobbies)
        let [s0, res] = await call('POST', `${T}/sessions/search`, {
            procedureIndex: 0, maxResults: 50, numUsers: 1, excludeXuid: steven.xuid,
            properties: [int('10000015', 160), int('10000047', 38), int('10000048', 50),
                int('10000049', 46), int('1000004A', 50)],
            contexts: ctxs,
        }, steven.token, ours);
        assert.strictEqual(s0, 200);
        assert.deepStrictEqual(res.sessions.map((x) => x.sessionId), [sidHighFull, sidHigh, sidMid, sidLow],
            'in-range fuller -> in-range smaller -> closer out-of-range -> distant out-of-range');

        // Delete both high-skill lobbies: skill 48 player searching still gets mid-skill (30) ahead of low-skill (12)
        await call('DELETE', `${T}/sessions/${sidHigh}`, undefined, hHigh.token, ours);
        await call('DELETE', `${T}/sessions/${sidHighFull}`, undefined, hHighFull.token, ours);
        // Mark the low-skill lobby as bot-backfilled: Halo 3 Online high-skill player still finds it cleanly
        [s0] = await call('POST', `${T}/sessions/${sidLow}/bots`, { count: 3 }, hLow.token, ours);
        assert.strictEqual(s0, 200);

        [s0, res] = await call('POST', `${T}/sessions/search`, {
            procedureIndex: 0, maxResults: 50, numUsers: 1, excludeXuid: steven.xuid,
            properties: [int('10000015', 160), int('10000047', 1), int('10000048', 50),
                int('10000049', 38), int('1000004A', 50)],
            contexts: ctxs,
        }, steven.token, ours);
        assert.strictEqual(s0, 200);
        assert.deepStrictEqual(res.sessions.map((x) => x.sessionId), [sidMid, sidLow],
            'widened search with avg skill target puts closer skill band first and still returns bot-backfilled lower-skill lobby');
    }

    // in-game server maintenance/announcement notice piggybacked on POST /xlive/v1/players & GET /status
    {
        const noticeFile = path.join(dir, 'data', 'notice.json');
        let [s0, hb] = await call('POST', '/xlive/v1/players', {
            xuid: a.xuid, gamertag: a.name, machineId: a.machineId, macAddress: a.macHex,
            hostAddress: '127.0.0.1', port: 3074,
        }, a.token);
        assert.strictEqual(s0, 200);
        assert.strictEqual(hb.notice, undefined, 'no notice when notice.json is absent');

        fs.writeFileSync(noticeFile, JSON.stringify({
            id: 'maint-1', title: 'Server Maintenance', text: 'Restarting in 5 minutes',
            hint: 'Back online in ~10s', expiresAt: Date.now() + 60000,
        }));
        [s0, hb] = await call('POST', '/xlive/v1/players', {
            xuid: a.xuid, gamertag: a.name, machineId: a.machineId, macAddress: a.macHex,
            hostAddress: '127.0.0.1', port: 3074,
        }, a.token);
        assert.strictEqual(s0, 200);
        assert.strictEqual(hb.notice.id, 'maint-1');
        assert.strictEqual(hb.notice.title, 'Server Maintenance');
        assert.strictEqual(hb.notice.text, 'Restarting in 5 minutes');
        assert.strictEqual(hb.notice.hint, 'Back online in ~10s');
        const [st0, statusBody] = await call('GET', '/status');
        assert.strictEqual(st0, 200);
        assert.strictEqual(statusBody.notice.id, 'maint-1');

        // expired notice is ignored cleanly
        fs.writeFileSync(noticeFile, JSON.stringify({
            id: 'maint-old', title: 'Old', text: 'Expired', expiresAt: Date.now() - 1000,
        }));
        [s0, hb] = await call('POST', '/xlive/v1/players', {
            xuid: a.xuid, gamertag: a.name, machineId: a.machineId, macAddress: a.macHex,
            hostAddress: '127.0.0.1', port: 3074,
        }, a.token);
        assert.strictEqual(s0, 200);
        assert.strictEqual(hb.notice, undefined, 'expired notice is not returned');
        fs.unlinkSync(noticeFile);
    }

    console.log('smoke test passed');
}

main().then(() => 0, (e) => { console.error(e); return 1; }).then((code) => {
    server.kill();
    process.exit(code);
});
