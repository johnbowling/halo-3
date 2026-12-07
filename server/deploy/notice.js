#!/usr/bin/env node
// Set, inspect, or clear an in-game server notice (DATA_DIR/notice.json).
// Connected Halo 3 Online players receive the notice as an in-game Xbox 360-style toast on their next 15s heartbeat
// (POST /xlive/v1/players), once per unique notice id, without restarting server.js.
//
// Usage:
//   sudo -u halo3 node notice.js "Server restarting in 5 minutes for an update"
//   sudo -u halo3 node notice.js "Restarting in 2 minutes" --title "Server Maintenance" --hint "Back online in ~10s" --minutes 10
//   sudo -u halo3 node notice.js --show
//   sudo -u halo3 node notice.js --clear
'use strict';

const fs = require('fs');
const path = require('path');

function defaultDataDir() {
    if (process.env.DATA_DIR)
        return path.resolve(process.env.DATA_DIR);
    if (fs.existsSync('/opt/halo3-server/data'))
        return '/opt/halo3-server/data';
    return path.resolve(__dirname, '..', 'data');
}

function usage() {
    console.error(
        'Usage:\n' +
        '  node notice.js "<message>" [--title "<title>"] [--hint "<hint>"] [--minutes <n>] [--data-dir <dir>]\n' +
        '  node notice.js --show [--data-dir <dir>]\n' +
        '  node notice.js --clear [--data-dir <dir>]'
    );
    process.exit(2);
}

const args = process.argv.slice(2);
let dataDir = defaultDataDir();
let title = 'Server Maintenance';
let hint = '';
let minutes = 15;
let mode = 'set';
const positional = [];

for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--clear') {
        mode = 'clear';
    } else if (a === '--show') {
        mode = 'show';
    } else if (a === '--title' && i + 1 < args.length) {
        title = args[++i];
    } else if (a === '--hint' && i + 1 < args.length) {
        hint = args[++i];
    } else if (a === '--minutes' && i + 1 < args.length) {
        minutes = Number(args[++i]);
    } else if (a === '--data-dir' && i + 1 < args.length) {
        dataDir = path.resolve(args[++i]);
    } else if (a === '-h' || a === '--help') {
        usage();
    } else if (a.startsWith('--')) {
        console.error(`Unknown option: ${a}`);
        usage();
    } else {
        positional.push(a);
    }
}

const file = path.join(dataDir, 'notice.json');

if (mode === 'clear') {
    try {
        fs.unlinkSync(file);
        console.log(`Cleared server notice (${file}).`);
    } catch (e) {
        if (e.code === 'ENOENT')
            console.log('No active server notice.');
        else
            throw e;
    }
    process.exit(0);
}

if (mode === 'show') {
    try {
        const n = JSON.parse(fs.readFileSync(file, 'utf8'));
        const expired = n.expiresAt > 0 && Date.now() >= n.expiresAt;
        console.log(JSON.stringify({ ...n, active: !expired }, null, 2));
    } catch (e) {
        if (e.code === 'ENOENT')
            console.log('No active server notice.');
        else
            throw e;
    }
    process.exit(0);
}

const text = positional.join(' ').trim();
if (!text)
    usage();
if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) {
    console.error('--minutes must be between 0 (no expiry) and 1440.');
    process.exit(2);
}

fs.mkdirSync(dataDir, { recursive: true });
const nowMs = Date.now();
const notice = {
    id: `n-${nowMs}`,
    title: String(title || 'Server Notice').trim().slice(0, 63) || 'Server Notice',
    text: text.slice(0, 127),
    hint: String(hint || '').trim().slice(0, 63),
    expiresAt: minutes > 0 ? nowMs + Math.round(minutes * 60000) : 0,
};
const tmp = `${file}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(notice, null, 2) + '\n', { mode: 0o644 });
fs.renameSync(tmp, file);
console.log(`Published notice ${notice.id}: "${notice.title}" — ${notice.text}` +
    (notice.expiresAt ? ` (expires ${new Date(notice.expiresAt).toISOString()})` : ' (no expiry)'));
