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

const API = 18080, RELAY = 13075, STORAGE = 18000;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h3srv-'));
const storageDir = path.join(dir, 'ts');
fs.mkdirSync(path.join(storageDir, 'default_hoppers', '00109'), { recursive: true });
fs.writeFileSync(path.join(storageDir, 'default_hoppers', '00109', 'game_set_006.bin'), 'GSET');

const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, API_PORT: API, RELAY_PORT: RELAY, STORAGE_PORT: STORAGE, DATA_DIR: path.join(dir, 'data'),
        STORAGE_DIR: storageDir, PUBLIC_IP: '127.0.0.1' },
    stdio: ['ignore', 'inherit', 'inherit'],
});

function call(method, p, body, token) {
    return new Promise((resolve, reject) => {
        const text = body === undefined ? '' : JSON.stringify(body);
        const headers = { 'X-Halo3-Protocol-Version': '1', Accept: 'application/json' };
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

    // stats + delete + unsupported routes
    [st, body] = await call('POST', `${T}/stats/read`, { xuids: [a.xuid], specs: [] }, a.token);
    assert.deepStrictEqual([st, body], [200, { views: [] }]);
    [st] = await call('GET', '/xlive/v1/friends', undefined, a.token);
    assert.strictEqual(st, 404);
    [st] = await call('DELETE', `${T}/sessions/${sid}`, undefined, b.token);
    assert.strictEqual(st, 200);
    [st] = await call('GET', `${T}/sessions/${sid}`, undefined, a.token);
    assert.strictEqual(st, 404);
    [st] = await call('POST', '/xlive/v1/relay/ticket', {}, 'bogus');
    assert.strictEqual(st, 401);

    console.log('smoke test passed');
}

main().then(() => 0, (e) => { console.error(e); return 1; }).then((code) => {
    server.kill();
    process.exit(code);
});
