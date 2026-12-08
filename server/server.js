#!/usr/bin/env node
// Halo 3 PC port: a self-hosted online server (accounts, friends and game invites, matchmaking sessions, player
// statistics, the H3RL UDP relay and the title storage that holds the matchmaking playlists). No dependencies beyond
// Node.js 18+.
//
// The contract it implements is the one the game's client code expects (port/sdk/online/live.c and lan.c). Three
// listeners:
//   API        HTTP /xlive/v1/...      API_PORT (default 8080); put HTTPS in front of it (Caddy), because the game
//                                      only uses the relay with an https:// server
//   relay      UDP                     RELAY_PORT (default 3075); must be on the same public IPv4 as the API's name
//   storage    plain HTTP/1.0 over TCP STORAGE_PORT (default 8000); serves STORAGE_DIR/default_hoppers/...
//
// Environment:
//   PUBLIC_IP     the server's public IPv4, given to the game as the title-storage address (default: resolved from
//                 the Host the game used)
//   DATA_DIR      where accounts, friends, player statistics (EXP) and the ticket key are kept (default ./data)
//   STORAGE_DIR   title storage root (default ./title_storage)
//   API_HOST      address the API listens on (default 127.0.0.1: behind the HTTPS proxy)
//   MONTHLY_MB    outgoing data allowed a calendar month (0 = no limit). Past it the relay stops carrying game
//                 traffic (only players who cannot connect directly need that); everything else keeps working.
//   RANKED_SKILL_MATCH_DELTA  minimum ranked maximum_skill_level_match_delta served in matchmaking_hopper_011.bin
//                 (default 50; 0 keeps the file on disk untouched)
//   LOG           1 = log every API request
//   TLS_CERT, TLS_KEY  PEM files: serve the API over HTTPS itself (local testing; production uses Caddy)
'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const zlib = require('zlib');

const API_PORT = +(process.env.API_PORT || 8080);
const API_HOST = process.env.API_HOST || '127.0.0.1';
const RELAY_PORT = +(process.env.RELAY_PORT || 3075);
const STORAGE_PORT = +(process.env.STORAGE_PORT || 8000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || path.join(__dirname, 'title_storage'));
const PUBLIC_IP = process.env.PUBLIC_IP || '';
const VERBOSE = process.env.LOG === '1';
// TLS_CERT / TLS_KEY (PEM files): serve the API over HTTPS directly, for testing without a proxy
const TLS_CERT = process.env.TLS_CERT || '';
const TLS_KEY = process.env.TLS_KEY || '';

const TITLE = '4D5307E6';
const PROTOCOL_VERSION = 1;
const PLAYER_TIMEOUT_MS = 60000; // the game heartbeats every 15 s
const RELAY_REGISTRATION_MS = 20000; // the game re-registers every 5 s
const TICKET_TTL_S = 3600;
const MONTHLY_BYTES = +(process.env.MONTHLY_MB || 0) * 1024 * 1024;
const BOT_DATA_MAX_BYTES = process.env.BOT_DATA_MAX_BYTES !== undefined
    ? Math.max(4096, +process.env.BOT_DATA_MAX_BYTES)
    : Math.max(0, +(process.env.BOT_DATA_MAX_MB || 2048)) * 1024 * 1024;
const BOT_TELEMETRY_MIN_INTERVAL_MS = process.env.BOT_TELEMETRY_MIN_INTERVAL_MS !== undefined
    ? Math.max(0, +process.env.BOT_TELEMETRY_MIN_INTERVAL_MS)
    : 60000;
const BOT_RECORDING_MAX_BYTES = 1572864; // 1.5 MB compressed cap per match upload
const BOT_RECORDING_MAX_RAW_BYTES = 8 * 1024 * 1024; // 8 MB uncompressed safety cap (zip-bomb guard)
// Minimum ranked skill match delta served in matchmaking_hopper_011.bin (1-50; 0 keeps the file on disk untouched).
// Retail 2007 hoppers cap ranked playlists at +-10, which strands high-skill players (35-50) in small PC pools and
// causes ranked bot backfill to disband once a player's skill is >10 above the bots'.
const RANKED_SKILL_MATCH_DELTA = process.env.RANKED_SKILL_MATCH_DELTA === undefined
    ? 50 : Math.min(50, Math.max(0, Math.trunc(+process.env.RANKED_SKILL_MATCH_DELTA) || 0));

function log(...args) { console.log(new Date().toISOString(), ...args); }

// ---------------------------------------------------------------------------------------------------------------
// persistent state: accounts and the relay ticket key

fs.mkdirSync(DATA_DIR, { recursive: true });
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const KEY_FILE = path.join(DATA_DIR, 'ticket.key');

let ticketKey;
try {
    ticketKey = fs.readFileSync(KEY_FILE);
} catch {
    ticketKey = crypto.randomBytes(32);
    fs.writeFileSync(KEY_FILE, ticketKey, { mode: 0o600 });
}

// xuid (16 uppercase hex) -> { xuid, gamertag, tokenHash, created, port }. port: the game it was made with (see
// clientOf). Every account made before the server knew of other ports was made by Halo 3 Online's own game.
const accounts = new Map();
try {
    for (const a of JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'))) {
        if (!a.port)
            a.port = 'halo3online';
        accounts.set(a.xuid, a);
    }
} catch (e) {
    if (e.code !== 'ENOENT')
        throw e;
}
const byToken = new Map(); // tokenHash -> account
const byName = new Map(); // lower-case gamertag -> account
for (const a of accounts.values()) {
    byToken.set(a.tokenHash, a);
    byName.set(a.gamertag.toLowerCase(), a);
}

let saveTimer = null;
function saveAccounts() {
    if (saveTimer)
        return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        const tmp = ACCOUNTS_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify([...accounts.values()], null, 1), { mode: 0o600 });
        fs.renameSync(tmp, ACCOUNTS_FILE);
    }, 200);
}

// Player statistics (EXP, games played, games won): xuid -> { view id -> { column id -> number } }, the leaderboard
// rows Live used to keep. The game writes them during a match and reads them back to work out a player's rank.
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const stats = new Map();
try {
    for (const [xuid, views] of Object.entries(JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'))))
        stats.set(xuid, views);
} catch (e) {
    if (e.code !== 'ENOENT')
        throw e;
}

// What each player of a session had before the match being played there, so that every machine's copy of a result
// counts once. Kept on disk and apart from the sessions themselves: a result still counts when it arrives after its
// session is gone (the host left first, or this server was restarted in the middle of the match).
// session id -> { players: Set of xuids that were in it, hosts: Set of xuids that hosted it (their machine runs its
// bots), stats: Map xuid -> { before, closed, matchNo, skill }, matchNo: the match being played (each one numbered
// when its opening results come), opened: when they last came, ended: its closing results have come, skillSettings: the playlist's TrueSkill settings,
// touched: time }
const MATCHES_FILE = path.join(DATA_DIR, 'matches.json');
const MATCH_KEEP_MS = 6 * 3600000;
const matches = new Map();
try {
    for (const [sid, m] of Object.entries(JSON.parse(fs.readFileSync(MATCHES_FILE, 'utf8'))))
        if (Date.now() - m.touched < MATCH_KEEP_MS)
            matches.set(sid, { players: new Set(m.players), hosts: new Set(m.hosts || []),
                stats: new Map(Object.entries(m.stats)), touched: m.touched, matchNo: m.matchNo || 0,
                opened: m.opened || 0, ended: !!m.ended, skillSettings: m.skillSettings || null });
} catch (e) {
    if (e.code !== 'ENOENT')
        throw e;
}

// Halo 3 Online's bots (port/sdk/online/mp_bots.cpp): each of the game's bot profiles has one xuid of its own,
// 0009B070000080xx (xx = profile number, from 01), and its own statistics here like a player's, so it has a rank of its
// own. Bots have no account: their numbers are taken only from the machine that hosted the match, which runs them.
// (Games before bot profiles gave bots other 0009B070 xuids, one per lobby slot: not kept.)
const BOT_XUID = /^0009B070000080(?!00)[0-9A-F]{2}$/;
const isBotXuid = (xuid) => BOT_XUID.test(xuid);

let statsTimer = null;
function writeStatsFiles() {
    statsTimer = null;
    const kept = Object.fromEntries([...matches].map(([sid, m]) =>
        [sid, { players: [...m.players], hosts: [...m.hosts], stats: Object.fromEntries(m.stats), touched: m.touched,
            matchNo: m.matchNo || 0, opened: m.opened || 0, ended: !!m.ended, skillSettings: m.skillSettings || null }]));
    for (const [file, value] of [[STATS_FILE, Object.fromEntries(stats)], [MATCHES_FILE, kept]]) {
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
        fs.renameSync(tmp, file);
    }
}
function saveStats() {
    if (!statsTimer)
        statsTimer = setTimeout(writeStatsFiles, 1000);
}
// Friends: who is friends with whom (always both ways) and the friend requests still waiting for an answer.
const FRIENDS_FILE = path.join(DATA_DIR, 'friends.json');
const MAX_FRIENDS = 100; // the console's own limit, and the most the game asks for
const MAX_REQUESTS = 20; // waiting for one player's answer
const friendsOf = new Map(); // xuid -> Set of xuids
const requestsTo = new Map(); // xuid -> Map: the xuid that asked -> when
try {
    const kept = JSON.parse(fs.readFileSync(FRIENDS_FILE, 'utf8'));
    for (const [xuid, list] of Object.entries(kept.friends || {}))
        friendsOf.set(xuid, new Set(list));
    for (const [xuid, asked] of Object.entries(kept.requests || {}))
        requestsTo.set(xuid, new Map(Object.entries(asked)));
} catch (e) {
    if (e.code !== 'ENOENT')
        throw e;
}

let friendsTimer = null;
function writeFriendsFile() {
    friendsTimer = null;
    const value = {
        friends: Object.fromEntries([...friendsOf].filter(([, set]) => set.size).map(([xuid, set]) => [xuid, [...set]])),
        requests: Object.fromEntries([...requestsTo].filter(([, asked]) => asked.size)
            .map(([xuid, asked]) => [xuid, Object.fromEntries(asked)])),
    };
    const tmp = FRIENDS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(tmp, FRIENDS_FILE);
}
function saveFriends() {
    if (!friendsTimer)
        friendsTimer = setTimeout(writeFriendsFile, 1000);
}

// Achievements each player has earned, for the website's service record: xuid -> { achievement id -> when earned
// (Unix seconds) }. A console's achievements were Xbox Live's to keep; here the game keeps them on the PC
// (achievements.bin) and sends them all whenever it signs in or earns one, and this keeps the earliest time of each.
const ACHIEVEMENTS_FILE = path.join(DATA_DIR, 'achievements.json');
const MAX_ACHIEVEMENTS = 128; // what the game's achievements.bin holds
const achievementsOf = new Map();
try {
    for (const [xuid, earned] of Object.entries(JSON.parse(fs.readFileSync(ACHIEVEMENTS_FILE, 'utf8'))))
        achievementsOf.set(xuid, earned);
} catch (e) {
    if (e.code !== 'ENOENT')
        throw e;
}
let achievementsTimer = null;
function writeAchievementsFile() {
    achievementsTimer = null;
    const tmp = ACHIEVEMENTS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(achievementsOf)), { mode: 0o600 });
    fs.renameSync(tmp, ACHIEVEMENTS_FILE);
}
function saveAchievements() {
    if (!achievementsTimer)
        achievementsTimer = setTimeout(writeAchievementsFile, 1000);
}

// Careers, for the website's service record: what each player did in the games whose results the host uploaded at the
// end (see routeGameResult): xuid -> { games, won, tied, kills, deaths, assists, betrayals, suicides, headshots,
// bestSpree, score, medals: { medal name -> count }, weapons: { damage reporting type -> [kills, deaths, headshots] },
// recent: the last RECENT_GAMES games, newest first }. games: game unique id -> when it was counted, so each counts once.
const CAREERS_FILE = path.join(DATA_DIR, 'careers.json');
const RECENT_GAMES = 10;
const GAME_KEEP_MS = 7 * 86400000;
const careers = new Map();
const countedGames = new Map();
try {
    const kept = JSON.parse(fs.readFileSync(CAREERS_FILE, 'utf8'));
    for (const [xuid, career] of Object.entries(kept.players || {}))
        careers.set(xuid, career);
    for (const [id, t] of Object.entries(kept.games || {}))
        if (Date.now() - t < GAME_KEEP_MS)
            countedGames.set(id, t);
} catch (e) {
    if (e.code !== 'ENOENT')
        throw e;
}
let careersTimer = null;
function writeCareersFile() {
    careersTimer = null;
    const tmp = CAREERS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ players: Object.fromEntries(careers), games: Object.fromEntries(countedGames) }),
        { mode: 0o600 });
    fs.renameSync(tmp, CAREERS_FILE);
}
function saveCareers() {
    if (!careersTimer)
        careersTimer = setTimeout(writeCareersFile, 1000);
}

// a restart (systemd sends SIGTERM) must not lose the results or the friends of the last second
for (const signal of ['SIGTERM', 'SIGINT'])
    process.on(signal, () => {
        for (const m of matches.values()) // a match whose results are still settling: rate it now
            if (m.skillTimer) {
                clearTimeout(m.skillTimer);
                rateMatch(m, m.skillXuid);
            }
        if (statsTimer) {
            clearTimeout(statsTimer);
            writeStatsFiles();
        }
        if (friendsTimer) {
            clearTimeout(friendsTimer);
            writeFriendsFile();
        }
        if (achievementsTimer) {
            clearTimeout(achievementsTimer);
            writeAchievementsFile();
        }
        if (careersTimer) {
            clearTimeout(careersTimer);
            writeCareersFile();
        }
        process.exit(0);
    });

function matchPlayers(sid, xuids, hosts = []) {
    let match = matches.get(sid);
    if (!match)
        matches.set(sid, match = { players: new Set(), hosts: new Set(), stats: new Map(), touched: 0, matchNo: 0,
            opened: 0, ended: false, skillSettings: null });
    match.touched = Date.now();
    for (const xuid of xuids)
        if (match.players.size < 64)
            match.players.add(xuid);
    for (const xuid of hosts)
        if (match.hosts.size < 16)
            match.hosts.add(xuid);
    saveStats();
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function newXuid() {
    // real-Live style 0x0009xxxxxxxxxxxx: bits 54-55 stay clear (the game puts guest numbers there)
    for (;;) {
        const low = crypto.randomBytes(6).toString('hex').toUpperCase();
        const xuid = '0009' + low;
        if (!accounts.has(xuid) && !low.startsWith('B070')) // 0009B070...: the game's bots
            return xuid;
    }
}

// ---------------------------------------------------------------------------------------------------------------
// outgoing data this calendar month (kept across restarts), for MONTHLY_MB
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');
const month = () => new Date().toISOString().slice(0, 7);
let usage = { month: month(), bytes: 0 };
try {
    const u = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
    if (u.month === usage.month && Number.isFinite(u.bytes))
        usage = u;
} catch { /* a new month or a new server */ }
let usageDirty = false;
let relayCapLogged = false;
function countOut(bytes) {
    if (usage.month !== month()) {
        usage = { month: month(), bytes: 0 };
        relayCapLogged = false;
    }
    usage.bytes += bytes + 28; // + IP and UDP/TCP headers, roughly
    usageDirty = true;
}
function relayAllowed() {
    if (!MONTHLY_BYTES || usage.month !== month() || usage.bytes < MONTHLY_BYTES)
        return true;
    if (!relayCapLogged) {
        relayCapLogged = true;
        log(`monthly data limit reached (${Math.round(usage.bytes / 1048576)} MB): relay forwarding off until next month`);
    }
    return false;
}
setInterval(() => {
    if (usageDirty) {
        usageDirty = false;
        fs.writeFile(USAGE_FILE, JSON.stringify(usage), () => {});
    }
}, 30000).unref();

// ---------------------------------------------------------------------------------------------------------------
// in-memory state: online consoles, sessions, relay registrations

// xuid -> { xuid, gamertag, machineId, mac, lastSeen, sponsor }
const players = new Map();
// SID -> session (see createSession)
const sessions = new Map();
// mac (12 hex) -> { xuid, address, port, expires }
const relayByMac = new Map();

const now = () => Date.now();
const online = (xuid) => {
    const p = players.get(xuid);
    return p && now() - p.lastSeen < PLAYER_TIMEOUT_MS;
};

const HEX16 = /^[0-9A-Fa-f]{16}$/;
const HEX12 = /^[0-9A-Fa-f]{12}$/;
const HEX8 = /^[0-9A-Fa-f]{8}$/;
const upper = (s) => String(s).toUpperCase();
const plainIp = (ip) => String(ip || '').replace(/^::ffff:/i, ''); // an IPv4 address as an IPv6 socket gives it
const guestNumber = (xuid) => Number((BigInt('0x' + xuid) >> 54n) & 3n);
const sponsorOf = (xuid) => (BigInt('0x' + xuid) & ~(3n << 54n)).toString(16).toUpperCase().padStart(16, '0');

// ---------------------------------------------------------------------------------------------------------------
// HTTP API

class HttpError extends Error {
    constructor(status, error, detail) {
        super(detail || error);
        this.status = status;
        this.body = { error, detail: detail || error };
    }
}

function authAccount(req, required = true) {
    const h = req.headers.authorization || '';
    const m = /^Bearer (\S+)$/.exec(h);
    if (!m) {
        if (required)
            throw new HttpError(401, 'unauthorized', 'Sign in again.');
        return null;
    }
    const account = byToken.get(sha256(m[1]));
    if (!account && required)
        throw new HttpError(401, 'unauthorized', 'Your sign-in was not recognised.');
    if (account)
        noteClient(account, req);
    return account || null;
}

// ---------------------------------------------------------------------------------------------------------------
// Cross-play: other ports of the game on this server. Halo 3 Online's own game names itself on every request
// (X-Halo3-Client: halo3online/<version>; net=<n>, from v0.14.0); another port's game sends nothing, and is "other".
// An older Halo 3 Online game sends nothing either: its account (made by it) still says halo3online.
//   net: what the games send each other during a match. A Halo 3 Online release that changes it takes a new number,
//        and only games with the same one meet. Older releases (no header) are net 1.
//   CROSSPLAY_NETS (default "1"): the Halo 3 Online nets that other ports' games may meet in matchmaking; "none"
//        keeps every other port's players to themselves, should one of them stop working with ours.
const OURS = 'halo3online';
const CROSSPLAY_NETS = new Set(String(process.env.CROSSPLAY_NETS ?? '1').split(',').map(Number).filter((n) => n > 0));
const clientByXuid = new Map(); // xuid -> { port, version, net } of the game it last signed in with (not kept)

function clientOf(req) {
    const m = /^([a-z0-9][a-z0-9_.-]{0,31})\/([0-9A-Za-z_.+-]{1,32})(?:;\s*net=(\d{1,5}))?$/i
        .exec(String(req.headers['x-halo3-client'] || '').trim());
    return m ? { port: m[1].toLowerCase(), version: m[2], net: m[3] ? +m[3] : 1 } : null;
}

function noteClient(account, req) {
    const told = clientOf(req);
    const client = told ? { ...told, named: true } : { port: account.port || 'other', version: '', net: 1, named: false };
    clientByXuid.set(account.xuid, client);
    if (told && account.port !== told.port) {
        account.port = told.port;
        saveAccounts();
    }
}

const clientFor = (xuid) => clientByXuid.get(xuid) ||
    { port: (accounts.get(xuid) && accounts.get(xuid).port) || 'other', version: '', net: 1 };

// Whether two players' games may meet in matchmaking.
function canMeet(a, b) {
    if (a.port === OURS && b.port === OURS)
        return a.net === b.net;
    if (a.port !== OURS && b.port !== OURS)
        return true; // other ports among themselves: as before cross-play
    return CROSSPLAY_NETS.has(a.port === OURS ? a.net : b.net);
}

const GAMERTAG = /^[A-Za-z0-9][A-Za-z0-9 ]{0,14}$/;

// Gamertags with a slur in them: refused when an account is made or renamed, and kept off the website (search,
// leaderboard, record pages) for any made before this check. Letters standing in for others (1 for i, 4 for a...),
// spaces and dots are undone first.
const OFFENSIVE = /n+i+gg|f+a+gg|f+a+g+o+t|fags?$|k+i+k+e|ch+i+n+k|tr+a+nn+(y|ie)|r+e+t+a+r+d|w+e+t+b+a+c+k|h+i+t+i+e+r|n+a+z+i+s?$/;
function offensiveGamertag(gamertag) {
    const plain = gamertag.toLowerCase().replace(/[\s_.-]/g, '').replace(/[1l!|]/g, 'i').replace(/[0]/g, 'o')
        .replace(/[3]/g, 'e').replace(/[4@]/g, 'a').replace(/[5$]/g, 's').replace(/[7]/g, 't');
    return OFFENSIVE.test(plain);
}
const NOT_ALLOWED = "That gamertag isn't allowed on Halo 3 Online. Choose another name.";

// account creation limit per address: 10 an hour
const creations = new Map();
function creationAllowed(ip) {
    const list = (creations.get(ip) || []).filter((t) => now() - t < 3600000);
    if (list.length >= 10)
        return false;
    list.push(now());
    creations.set(ip, list);
    return true;
}

function routeAccounts(req, body) {
    const presented = authAccount(req, false);
    if (req.headers.authorization && !presented)
        throw new HttpError(401, 'unauthorized', 'Your sign-in was not recognised.');
    const wanted = typeof body.gamertag === 'string' ? body.gamertag.trim() : '';
    if (presented) {
        // A name given by the server's owner (deploy/rename-account.js) stays: the game keeps sending the old one,
        // and gets the new one back, which it then saves and uses.
        if (presented.nameLocked)
            return [200, { xuid: presented.xuid, gamertag: presented.gamertag }];
        // resume; a different name is a rename when it is free
        if (wanted && wanted.toLowerCase() !== presented.gamertag.toLowerCase() && offensiveGamertag(wanted))
            throw new HttpError(400, 'invalid', NOT_ALLOWED);
        if (wanted && wanted.toLowerCase() !== presented.gamertag.toLowerCase() && GAMERTAG.test(wanted) &&
            !byName.has(wanted.toLowerCase())) {
            byName.delete(presented.gamertag.toLowerCase());
            presented.gamertag = wanted;
            byName.set(wanted.toLowerCase(), presented);
            saveAccounts();
        }
        return [200, { xuid: presented.xuid, gamertag: presented.gamertag }];
    }
    if (!GAMERTAG.test(wanted))
        throw new HttpError(400, 'invalid', 'Gamertags are 1-15 letters, digits or spaces.');
    if (offensiveGamertag(wanted))
        throw new HttpError(400, 'invalid', NOT_ALLOWED);
    if (byName.has(wanted.toLowerCase()))
        throw new HttpError(409, 'taken', 'That gamertag is taken.');
    if (!creationAllowed(req.clientIp))
        throw new HttpError(429, 'rate_limited', 'Too many new accounts from this address. Try again later.');
    const token = crypto.randomBytes(36).toString('base64url');
    const told = clientOf(req);
    const account = { xuid: newXuid(), gamertag: wanted, tokenHash: sha256(token), created: new Date().toISOString(),
        port: told ? told.port : 'other' };
    accounts.set(account.xuid, account);
    byToken.set(account.tokenHash, account);
    byName.set(wanted.toLowerCase(), account);
    saveAccounts();
    log('account created', account.xuid, JSON.stringify(account.gamertag), account.port);
    noteClient(account, req);
    return [201, { xuid: account.xuid, gamertag: account.gamertag, token }];
}

const NOTICE_FILE = path.join(DATA_DIR, 'notice.json');
let noticeCache = { mtimeMs: -1, size: -1, data: null };

// Active server-wide announcement/maintenance notice (from DATA_DIR/notice.json, managed via deploy/notice.js).
// Returns { id, title, text, hint, expiresAt } while active, or null when missing/cleared/expired.
function activeNotice() {
    let st;
    try {
        st = fs.statSync(NOTICE_FILE);
    } catch {
        noticeCache = { mtimeMs: -1, size: -1, data: null };
        return null;
    }
    if (st.mtimeMs !== noticeCache.mtimeMs || st.size !== noticeCache.size) {
        let parsed = null;
        try {
            const raw = JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8'));
            if (raw && typeof raw === 'object') {
                const id = String(raw.id || '').trim().slice(0, 63);
                const text = String(raw.text || '').trim().slice(0, 127);
                const title = String(raw.title || 'Server Notice').trim().slice(0, 63) || 'Server Notice';
                const hint = String(raw.hint || '').trim().slice(0, 63);
                const expiresAt = Number(raw.expiresAt || 0);
                if (id && text)
                    parsed = { id, title, text, hint, expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0 };
            }
        } catch { /* ignore malformed notice.json */ }
        noticeCache = { mtimeMs: st.mtimeMs, size: st.size, data: parsed };
    }
    const n = noticeCache.data;
    if (!n)
        return null;
    if (n.expiresAt > 0 && now() >= n.expiresAt)
        return null;
    return { id: n.id, title: n.title, text: n.text, ...(n.hint ? { hint: n.hint } : {}), ...(n.expiresAt > 0 ? { expiresAt: n.expiresAt } : {}) };
}

// What a player is doing, as their game says with each heartbeat ("activity": {"text": "FFA Slayer on Construct",
// "matchSeconds": 264, "look": "1ff546e26..."}), for their friends' lobbies: the text (one line, at most ACTIVITY_MAX characters) and, in a
// match, when it started (kept while the text stays the same, so the friends' match clocks do not jump with each
// heartbeat's rounding). A game without it sends none: its friends see only online / in a match.
const ACTIVITY_MAX = 48;
function playerActivity(activity, before) {
    if (!activity || typeof activity !== 'object' || typeof activity.text !== 'string')
        return {};
    const text = activity.text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
        .slice(0, ACTIVITY_MAX);
    if (!text)
        return {};
    // how their nameplate looks (colour, emblem, rank), opaque to the server: letters and digits only
    const look = typeof activity.look === 'string' && /^[0-9A-Za-z]{1,79}$/.test(activity.look) ? activity.look : null;
    const seconds = activity.matchSeconds;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > 86400)
        return { activity: text, look };
    const started = now() - Math.floor(seconds) * 1000;
    const kept = before && before.activity === text && before.matchStarted &&
        Math.abs(before.matchStarted - started) < 10000;
    return { activity: text, look, matchStarted: kept ? before.matchStarted : started };
}

function routePlayers(req, body) {
    const xuid = upper(body.xuid || '');
    const machineId = upper(body.machineId || '');
    if (!HEX16.test(xuid) || !HEX16.test(machineId))
        throw new HttpError(400, 'invalid', 'xuid and machineId are required.');
    const account = authAccount(req, false);
    const guest = guestNumber(xuid);
    if (guest === 0) {
        if (!account || account.xuid !== xuid)
            throw new HttpError(401, 'unauthorized', 'Sign in again.');
    } else {
        // a guest: its sponsor must be online from the same console
        const sponsor = players.get(sponsorOf(xuid));
        if (!sponsor || sponsor.machineId !== machineId || !online(sponsor.xuid))
            throw new HttpError(403, 'forbidden', 'The guest\'s sponsor is not signed in on this console.');
    }
    if (body.newInstance === true) {
        // a new run of this console: what an earlier run left behind goes
        for (const [sid, s] of sessions)
            if (s.hostXuid === xuid)
                deleteSession(sid, 'host restarted');
    }
    const gamertag = guest === 0 ? account.gamertag : String(body.gamertag || '').slice(0, 31);
    players.set(xuid, {
        xuid, gamertag, machineId, mac: upper(body.macAddress || ''), lastSeen: now(),
        sponsor: guest === 0 ? null : sponsorOf(xuid), ip: plainIp(req.clientIp),
        ...(guest === 0 ? playerActivity(body.activity, players.get(xuid)) : {}),
    });
    const notice = guest === 0 ? activeNotice() : null;
    return [200, notice ? { notice } : {}];
}

function relayTicket(xuid) {
    const expires = Math.floor(now() / 1000) + TICKET_TTL_S;
    const payload = `${xuid}.${expires}`;
    const mac = crypto.createHmac('sha256', ticketKey).update(payload).digest('base64url').slice(0, 32);
    return `rt.${payload}.${mac}`;
}

function checkTicket(ticket, xuid) {
    const m = /^rt\.([0-9A-F]{16})\.(\d+)\.([A-Za-z0-9_-]{32})$/.exec(ticket);
    if (!m || m[1] !== xuid || +m[2] < now() / 1000)
        return false;
    const want = crypto.createHmac('sha256', ticketKey).update(`${m[1]}.${m[2]}`).digest('base64url').slice(0, 32);
    return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[3]));
}

function routeRelayTicket(req) {
    const account = authAccount(req);
    return [200, { ticket: relayTicket(account.xuid), ttlSeconds: TICKET_TTL_S }];
}

// ---- sessions ----

function propsMap(list, map = new Map()) {
    if (Array.isArray(list))
        for (const p of list)
            if (p && HEX8.test(p.id || ''))
                map.set(upper(p.id), { id: upper(p.id), type: p.type, value: p.value });
    return map;
}

function filled(s) {
    let pub = 0, priv = 0;
    for (const isPrivate of s.members.values())
        isPrivate ? priv++ : pub++;
    return { pub, priv };
}

function summary(s) {
    const f = filled(s);
    return {
        sessionId: s.sid, xnaddr: s.xnaddr, xnkey: s.xnkey,
        openPublicSlots: Math.max(0, s.publicSlots - f.pub), openPrivateSlots: Math.max(0, s.privateSlots - f.priv),
        filledPublicSlots: f.pub, filledPrivateSlots: f.priv,
    };
}

function full(s) {
    return {
        ...summary(s), hostXuid: s.hostXuid, flags: s.flags, state: s.state,
        members: [...s.members].map(([xuid, isPrivate]) => ({ xuid, private: isPrivate })),
        properties: [...s.properties.values()], contexts: [...s.contexts.values()],
    };
}

function deleteSession(sid, why) {
    if (sessions.delete(sid) && VERBOSE)
        log('session', sid, 'removed:', why);
}

function hostFields(s, body) {
    if (typeof body.xnaddr !== 'string' || Buffer.from(body.xnaddr, 'base64').length !== 36 ||
        typeof body.xnkey !== 'string' || Buffer.from(body.xnkey, 'base64').length !== 16)
        throw new HttpError(400, 'invalid', 'xnaddr and xnkey are required.');
    s.xnaddr = body.xnaddr;
    s.xnkey = body.xnkey;
    s.hostAddress = String(body.hostAddress || '');
    s.port = +body.port || 0;
    s.macAddress = upper(body.macAddress || '');
}

function routeCreate(req, body) {
    const account = authAccount(req);
    const sid = upper(body.sessionId || '');
    if (!HEX16.test(sid))
        throw new HttpError(400, 'invalid', 'sessionId is required.');
    const hostXuid = upper(body.hostXuid || account.xuid);
    if (hostXuid !== account.xuid && sponsorOf(hostXuid) !== account.xuid)
        throw new HttpError(403, 'forbidden', 'Not your session.');
    const s = {
        sid, ownerXuid: account.xuid, hostXuid, flags: +body.flags || 0,
        publicSlots: Math.min(32, Math.max(0, +body.publicSlots || 0)),
        privateSlots: Math.min(32, Math.max(0, +body.privateSlots || 0)),
        members: new Map(), properties: propsMap(body.properties), contexts: propsMap(body.contexts),
        qosEnabled: false, state: 'lobby', created: now(),
    };
    hostFields(s, body);
    sessions.set(sid, s); // a session with this id from an earlier run is replaced
    matchPlayers(sid, [hostXuid, account.xuid], [hostXuid, account.xuid]);
    if (VERBOSE)
        log('session', sid, 'created by', account.gamertag, 'flags', s.flags, 'slots', s.publicSlots);
    return [200, {}];
}

function sessionFor(sid) {
    const s = sessions.get(sid);
    if (!s)
        throw new HttpError(404, 'not_found', 'No such session.');
    return s;
}

function requireHost(account, s) {
    if (account.xuid !== s.hostXuid && account.xuid !== s.ownerXuid && !s.members.has(account.xuid))
        throw new HttpError(403, 'forbidden', 'Not your session.');
}

// ---------------------------------------------------------------------------------------------------------------
// statistics: the property the game writes -> [the column it reads back, how a match's value joins the stored one,
// lowest and highest value accepted]. From the game's own tables (network_leaderboard.cpp, online_statistics_xenon.cpp).
const GLOBAL_STATS = {
    '10000006': [4, 'sum', 0, 10], // EXP earned
    '10000007': [5, 'sum', 0, 10], // EXP lost for quitting
    '10000008': [7, 'max', 1, 50], // highest skill
    '10000009': [10, 'sum', 0, 1], // ranked games: played, completed, won
    '1000000A': [9, 'sum', 0, 1],
    '1000000B': [11, 'sum', 0, 1],
    '1000000C': [13, 'sum', 0, 1], // social games: played, completed, won
    '1000000D': [12, 'sum', 0, 1],
    '1000000E': [14, 'sum', 0, 1],
    '10000012': [6, 'first', 1, 0xffffffff], // date of the first and of the latest game
    '10000013': [8, 'last', 1, 0xffffffff],
};
const CUSTOM_STATS = { '10000010': [1, 'sum', 0, 1], '10000011': [3, 'sum', 0, 1] }; // custom games: completed, won
const PLAYLIST_STATS = { // one view per playlist: skill, then games played, completed, won
    '10000016': [4, 'last', 1, 50], '10000003': [2, 'sum', 0, 1], '10000004': [1, 'sum', 0, 1], '10000005': [3, 'sum', 0, 1],
};
const STATS_REPEAT_MS = 60000;

function statRules(viewId) {
    if (viewId === 1)
        return GLOBAL_STATS;
    if (viewId === 3)
        return CUSTOM_STATS;
    if (viewId >= 2 && viewId <= 0x22)
        return PLAYLIST_STATS;
    return null; // 0xFFFExxxx / 0xFFFFxxxx hold the TrueSkill numbers Live worked out itself: not kept
}

function statView(v) {
    const viewId = v ? Number(v.viewId) : NaN;
    const properties = new Map();
    for (const p of (v && Array.isArray(v.properties) ? v.properties : []).slice(0, 64))
        if (p && typeof p.value === 'number' && Number.isFinite(p.value))
            properties.set(upper(p.id), Math.trunc(p.value));
    return { viewId, properties };
}

// Every machine in a match writes every player's numbers, twice: at the start (a game played, and the quit penalty
// up front) and at the end for those who stayed (a game completed, EXP for the winners, no penalty). So a write
// replaces what the same match wrote for that player before; only what was there before the match is added to.
function writeStats(session, xuid, body) {
    const views = (Array.isArray(body.views) ? body.views : []).slice(0, 16).map(statView)
        .filter((v) => statRules(v.viewId));
    if (!views.length)
        return;
    const global = views.find((v) => v.viewId === 1);
    const opening = !!global && !(global.properties.get('1000000A') > 0) && !(global.properties.get('1000000D') > 0);
    const t = now();
    session.touched = t;
    // A matchmaking match is numbered when its opening results come (every machine sends them within moments of each
    // other; the next match's come after this one's closing results, or a whole match later), and a player's record
    // belongs to one numbered match: so a player who quit one match starts afresh in the next, and a late result never
    // opens a match of its own. Custom games send no opening results: there a result more than STATS_REPEAT_MS after
    // the last one is another game.
    if (global) {
        if (!session.matchNo || (opening && (session.ended || t - (session.opened || 0) > STATS_REPEAT_MS))) {
            session.matchNo = (session.matchNo || 0) + 1;
            session.ended = false;
        }
        if (opening)
            session.opened = t;
        else
            session.ended = true;
    }
    let match = session.stats.get(xuid);
    if (!match || (global ? match.matchNo !== session.matchNo
            : match.closed && t - match.closed > STATS_REPEAT_MS)) {
        match = { before: {}, closed: 0, matchNo: global ? session.matchNo : 0 }; // the next match played here
        session.stats.set(xuid, match);
    }
    if (!opening && !match.closed)
        match.closed = t;
    let mine = stats.get(xuid);
    if (!mine)
        stats.set(xuid, mine = {});
    const was = JSON.stringify(mine);
    for (const v of views) {
        if (!(v.viewId in match.before))
            match.before[v.viewId] = { ...mine[v.viewId] };
        const columns = { ...match.before[v.viewId] };
        for (const [id, value] of v.properties) {
            const rule = statRules(v.viewId)[id];
            if (!rule)
                continue;
            const [column, how, lowest, highest] = rule;
            const old = columns[column];
            if (how === 'sum')
                columns[column] = (old || 0) + Math.min(highest, Math.max(lowest, value));
            else if (value < lowest || value > highest)
                continue;
            else if (how === 'max')
                columns[column] = Math.max(old || 0, value);
            else if (how === 'last' || !old)
                columns[column] = value;
        }
        mine[v.viewId] = columns;
    }
    noteSkillResult(session, xuid, match, mine, body, views, opening);
    saveStats();
    if (JSON.stringify(mine) !== was) // every machine sends the same numbers: say it once
        log('stats', accounts.has(xuid) ? JSON.stringify(accounts.get(xuid).gamertag) : 'bot ' + xuid,
            opening ? 'started a match:' : 'finished a match:',
            'exp', (mine[1] || {})[4] || 0, 'penalty', (mine[1] || {})[5] || 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Skill. The game shows max(the level its games won give, the level its TrueSkill rating gives), and games won stop
// at level 5 (9 wins: the network configuration's thresholds). Above that, the rating did it: Xbox Live worked out
// each player's TrueSkill (mu, sigma) per playlist from every match's result, and the game reads it back from
// view 0xFFFF00xx (ranked) or 0xFFFE00xx (social), columns 63 (mu) and 64 (sigma), as level = 8.33 * (mu - k * sigma).
// This does Live's part. The game's scale: a new player is mu 3, sigma 1.
//
// What the game writes for it (network_leaderboard.cpp): with each player's numbers, view 0xFFFF0000 holds their
// place (relative score: higher is better, teammates share it), team and update weight (1-100); and once per match,
// for no player (xuid 0), the playlist's TrueSkill settings: beta, tau and the chance of a draw.
const SKILL_WRITE_VIEW = 0xFFFF0000;
const P_RELATIVE_SCORE = '1000800A', P_TEAM = '1000800B', P_UPDATE_WEIGHT = '1000800D';
const P_BETA = '3000800E', P_TAU = '3000800F', P_DRAW = '10008010';
const MU_COLUMN = 63, SIGMA_COLUMN = 64;
const SKILL_START = { mu: 3, sigma: 1 };
const SKILL_DEFAULTS = { beta: 0.5, tau: 0.01, draw: 0.1 }; // Live's defaults on the game's scale (25/6, 25/300 at mu 25)
const SKILL_SETTLE_MS = +(process.env.SKILL_SETTLE_MS || 10000); // after a match's last result: each machine sends its results one by one, up to 5 s each

const isSkillView = (viewId) => viewId > 0xFFFE0000 && viewId <= 0xFFFF0020 && (viewId & 0xFFFF) >= 1 &&
    (viewId & 0xFFFF) <= 0x20;

// the playlist's rating view for a playlist view: XLAST index 0 is view 2 and index n is view n + 3, except that
// indexes 20 and 30 swap theirs (0x21 and 0x17: online_statistics_xenon.cpp); its ratings are 0xFFFx0000 + index + 1
function skillViewOf(playlistView, ranked) {
    const xlast = playlistView === 2 ? 0 : playlistView === 0x21 ? 20 : playlistView === 0x17 ? 30 : playlistView - 3;
    return (ranked ? 0xFFFF0000 : 0xFFFE0000) + xlast + 1;
}

function rawProperties(body, viewId) {
    const v = (Array.isArray(body.views) ? body.views : []).find((x) => x && Number(x.viewId) === viewId);
    const out = new Map();
    for (const p of (v && Array.isArray(v.properties) ? v.properties : []).slice(0, 16))
        if (p && typeof p.value === 'number' && Number.isFinite(p.value))
            out.set(upper(p.id), p.value);
    return out;
}

// the playlist's settings, from the host's write for no player
function noteSkillSettings(session, body) {
    const p = rawProperties(body, SKILL_WRITE_VIEW);
    const beta = p.get(P_BETA), tau = p.get(P_TAU), draw = p.get(P_DRAW);
    if (beta > 0.05 && beta < 5 && tau >= 0 && tau < 0.5)
        session.skillSettings = { beta, tau, draw: draw >= 0 && draw < 100 ? draw / 100 : SKILL_DEFAULTS.draw };
}

function noteSkillResult(session, xuid, match, mine, body, views, opening) {
    const p = rawProperties(body, SKILL_WRITE_VIEW);
    const playlist = views.find((v) => statRules(v.viewId) === PLAYLIST_STATS);
    const global = views.find((v) => v.viewId === 1);
    if (!playlist || !global || !p.has(P_TEAM))
        return;
    const view = skillViewOf(playlist.viewId, global.properties.get('10000009') > 0);
    if (!(view in match.before))
        match.before[view] = { ...mine[view] };
    // Rated with the result this player's last write gave, as Live was: a player who left before the end keeps the
    // opening one (relative score 0, the bottom place, and their team), since the closing writes leave them out.
    const weight = Math.min(100, Math.max(1, Math.trunc(p.has(P_UPDATE_WEIGHT) ? p.get(P_UPDATE_WEIGHT) : 100)));
    match.skill = { view, team: Math.trunc(p.get(P_TEAM)), weight, score: Math.trunc(p.get(P_RELATIVE_SCORE) || 0),
        finished: !opening };
    if (!opening) {
        // Rated as soon as everyone who started this match has a closing result, so the game's read of the new
        // rating straight after the match finds it; while someone has none (they left, or their machine is still
        // sending), once the results stop coming. Every later copy of a result rates it again from the same start.
        clearTimeout(session.skillTimer);
        session.skillXuid = xuid;
        session.skillTimer = null;
        let all = true;
        for (const rec of session.stats.values())
            if (rec.skill && rec.skill.view === view && rec.matchNo === match.matchNo && !rec.skill.finished)
                all = false;
        if (all)
            rateMatch(session, xuid);
        else
            session.skillTimer = setTimeout(() => { session.skillTimer = null; rateMatch(session, xuid); },
                SKILL_SETTLE_MS);
    }
}

// The game reads ratings straight after a match: a match still waiting on results is rated now with what it has
// (and again when the rest come).
function rateWaitingMatches(xuids) {
    for (const m of matches.values())
        if (m.skillTimer && m.stats && xuids.some((x) => {
            const rec = m.stats.get(x);
            return rec && rec.skill && rec.matchNo === m.matchNo;
        }))
            rateMatch(m, m.skillXuid);
}

const normPdf = (x) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
// Mills' ratio Φ(-z) / φ(z), to full double precision and without underflow however far out z is: the
// series for Φ near the middle, the continued fraction z + 1/(z + 2/(z + 3/(z + ...))) further out
function mills(z) {
    if (z < -3) // Φ(-z) is all but 1 here
        return 1 / normPdf(z) - mills(-z);
    if (z < 3) {
        let term = z, sum = z;
        for (let k = 1; k < 200 && Math.abs(term) > 1e-17 * Math.abs(sum); k++)
            sum += term *= z * z / (2 * k + 1);
        return (0.5 - normPdf(z) * sum) / normPdf(z);
    }
    let r = 0;
    for (let k = 400; k >= 1; k--)
        r = k / (z + r);
    return 1 / (z + r);
}
const normCdf = (x) => x < 0 ? normPdf(x) * mills(-x) : 1 - normPdf(x) * mills(x);
function normInv(p) {
    let lo = -40, hi = 40;
    for (let i = 0; i < 200; i++) {
        const mid = (lo + hi) / 2;
        if (normCdf(mid) < p)
            lo = mid;
        else
            hi = mid;
    }
    return (lo + hi) / 2;
}
// TrueSkill's corrections for one side winning (t: the gap in its favour, e: the draw margin), and for a draw;
// worked through Mills' ratio so that a result the ratings call all but impossible still comes out right
const vWin = (t, e) => 1 / mills(e - t);
const wWin = (t, e) => { const v = vWin(t, e); return v * (v + t - e); };
function drawParts(t, e) {
    const a = Math.abs(t), p = a - e, q = a + e;
    if (p < 3) { // near the middle: the plain formulas
        const d = normCdf(e - a) - normCdf(-e - a);
        const v = (normPdf(q) - normPdf(p)) / d;
        return { v, w: v * v + (-p * normPdf(p) + q * normPdf(q)) / d };
    }
    const r = Math.exp(-2 * a * e), d = mills(p) - r * mills(q); // both over φ(p)
    const v = (r - 1) / d;
    return { v, w: v * v + (-p + q * r) / d };
}
const vDraw = (t, e) => (t < 0 ? -1 : 1) * drawParts(t, e).v;
const wDraw = (t, e) => drawParts(t, e).w;

// One match, rated with TrueSkill as Herbrich, Minka and Graepel published it: the sides are ranked by place (teams in
// team games, players in free-for-all; a player who left before the end comes last), a side's performance is the sum
// of its players', and the chain of comparisons between neighbouring sides is solved by message passing until it
// settles. The game's update weight then sets what fraction of that update each player gets.
const gauss = (pi, tau) => ({ pi, tau });                 // natural form: precision, precision × mean
const fromMoments = (mu, v) => gauss(1 / v, mu / v);
const mul = (a, b) => gauss(a.pi + b.pi, a.tau + b.tau);
const div = (a, b) => gauss(a.pi - b.pi, a.tau - b.tau);
const meanOf = (g) => g.tau / g.pi;
// a + b or a - b of two independent variables, in natural form (a flat one gives a flat result)
function sumOf(a, b, sign) {
    if (!(a.pi > 0) || !(b.pi > 0))
        return gauss(0, 0);
    return fromMoments(meanOf(a) + sign * meanOf(b), 1 / a.pi + 1 / b.pi);
}

function rateSides(sides, settings) {
    const { beta, tau, draw } = settings;
    sides.sort((a, b) => b.place - a.place);
    for (const side of sides)
        for (const pl of side.players)
            pl.var = pl.sigma * pl.sigma + tau * tau;
    // each side's performance as its players' ratings and the game's luck predict it
    const prior = sides.map((s) => fromMoments(s.players.reduce((t, pl) => t + pl.mu, 0),
        s.players.reduce((t, pl) => t + pl.var + beta * beta, 0)));
    const n = sides.length;
    const toDiff = Array.from({ length: n - 1 }, () => gauss(0, 0));   // what each outcome says about its difference
    const up = Array.from({ length: n - 1 }, () => [gauss(0, 0), gauss(0, 0)]); // and so about its two sides
    const margin = (k) => normInv((draw + 1) / 2) * Math.sqrt(sides[k].players.length + sides[k + 1].players.length) * beta;
    const fromLeft = (k) => k > 0 ? up[k - 1][1] : gauss(0, 0);       // side k as the comparison before it sees it
    const fromRight = (k) => k < n - 1 ? up[k][0] : gauss(0, 0);      // and the one after it
    const update = (k) => {
        const a = mul(prior[k], fromLeft(k)), b = mul(prior[k + 1], fromRight(k + 1));
        const cavity = sumOf(a, b, -1);
        const sq = Math.sqrt(cavity.pi), t = cavity.tau / sq, e = margin(k) * sq;
        const tie = sides[k].place === sides[k + 1].place;
        const v = tie ? vDraw(t, e) : vWin(t, e), w = tie ? wDraw(t, e) : wWin(t, e);
        if (!(w > 0 && w < 1) || !Number.isFinite(v)) // cannot happen with real numbers: keep the last message
            return 0;
        const after = gauss(cavity.pi / (1 - w), (cavity.tau + sq * v) / (1 - w));
        const msg = div(after, cavity), change = Math.abs(msg.pi - toDiff[k].pi) + Math.abs(msg.tau - toDiff[k].tau);
        toDiff[k] = msg;
        up[k] = [sumOf(msg, b, 1), sumOf(a, msg, -1)];
        return change;
    };
    for (let pass = 0; pass < 50; pass++) {
        let change = 0;
        for (let k = 0; k < n - 1; k++)
            change += update(k);
        for (let k = n - 3; k >= 0; k--)
            change += update(k);
        if (n === 2 || change < 1e-9)
            break;
    }
    // what the outcome says about each side's performance, passed down to its players
    sides.forEach((side, k) => {
        const outcome = mul(fromLeft(k), fromRight(k));
        for (const pl of side.players) {
            const rest = side.players.reduce((t, o) => o === pl ? t : t + o.mu, 0);
            const restVar = side.players.reduce((t, o) => o === pl ? t : t + o.var + beta * beta, 0);
            // The update weight takes that fraction of the full update "in the canonical space of parameters": what
            // the outcome adds to the player's precision and precision × mean (Ralf Herbrich's description, quoted in
            // Moserware's Skills, Rating.GetPartialUpdate). 100 gives the full update.
            const f = pl.weight / 100;
            let newMu = pl.mu, newVar = pl.var;
            if (outcome.pi > 0) {
                const own = fromMoments(meanOf(outcome) - rest, 1 / outcome.pi + restVar + beta * beta);
                const post = mul(fromMoments(pl.mu, pl.var), gauss(f * own.pi, f * own.tau));
                newMu = meanOf(post), newVar = 1 / post.pi;
            }
            const ok = Number.isFinite(newMu) && Number.isFinite(newVar) && newVar > 0;
            pl.newMu = ok ? newMu : pl.mu;
            pl.newSigma = ok ? Math.sqrt(newVar) : pl.sigma;
        }
    });
}

// Rate the match whose result `xuid` just sent: everyone in the session with a record of the same numbered match.
// Each player's rating from before the match is kept with their match record, so a result that comes again (every
// machine sends it) works the same rating out again rather than counting twice.
function rateMatch(session, xuid) {
    const mine = session.stats.get(xuid);
    if (!mine || !mine.skill)
        return;
    const view = mine.skill.view;
    const players = [];
    for (const [x, rec] of session.stats)
        if (rec.skill && rec.skill.view === view && rec.matchNo === mine.matchNo) {
            const before = rec.before[view] || {};
            const mu = typeof before[MU_COLUMN] === 'number' ? before[MU_COLUMN] : SKILL_START.mu;
            const sigma = typeof before[SIGMA_COLUMN] === 'number' ? before[SIGMA_COLUMN] : SKILL_START.sigma;
            players.push({ xuid: x, mu, sigma, weight: rec.skill.weight, team: rec.skill.team,
                place: rec.skill.score === null ? 0 : rec.skill.score, left: !rec.skill.finished });
        }
    // Quitting is a loss, as the game warns when a player goes to leave: the sides are the teams (each player its own
    // in free-for-all), placed by where their players who stayed finished; a side that everyone left comes below all
    // of them. Quitters still count towards their team's strength, so the players who stayed are rated for the match
    // as it was played. A quitter whose teammates stayed is then rated again, with their team placed below every
    // other: the match as a loss for them, whichever team won.
    const byTeam = new Map();
    for (const pl of players) {
        if (!byTeam.has(pl.team))
            byTeam.set(pl.team, []);
        byTeam.get(pl.team).push(pl);
    }
    if (byTeam.size < 2 || !players.some((pl) => !pl.left))
        return;
    const placeOf = new Map(), stayed = players.filter((pl) => !pl.left).map((pl) => pl.place);
    const bottom = Math.min(...stayed) - 1;
    for (const [team, members] of byTeam) {
        const finished = members.filter((pl) => !pl.left);
        placeOf.set(team, finished.length ? Math.max(...finished.map((pl) => pl.place)) : bottom);
    }
    const settings = session.skillSettings || SKILL_DEFAULTS;
    const rateTeams = (place) => {
        const copies = new Map(players.map((pl) => [pl, { mu: pl.mu, sigma: pl.sigma, weight: pl.weight }]));
        rateSides([...byTeam].map(([team, members]) => ({ place: place(team), players: members.map((pl) => copies.get(pl)) })),
            settings);
        return copies;
    };
    const rated = rateTeams((team) => placeOf.get(team));
    for (const pl of players)
        [pl.newMu, pl.newSigma] = [rated.get(pl).newMu, rated.get(pl).newSigma];
    for (const [team, members] of byTeam) {
        if (!members.some((pl) => pl.left) || placeOf.get(team) === bottom)
            continue; // no quitter here, or everyone on it left (already placed last)
        const lost = rateTeams((t) => t === team ? bottom : placeOf.get(t));
        for (const pl of members)
            if (pl.left)
                [pl.newMu, pl.newSigma] = [lost.get(pl).newMu, lost.get(pl).newSigma];
    }
    let changed = false;
    for (const pl of players) {
        let theirs = stats.get(pl.xuid);
        if (!theirs)
            stats.set(pl.xuid, theirs = {});
        const was = theirs[view];
        if (!was || was[MU_COLUMN] !== pl.newMu || was[SIGMA_COLUMN] !== pl.newSigma)
            changed = true;
        theirs[view] = { [MU_COLUMN]: pl.newMu, [SIGMA_COLUMN]: pl.newSigma };
    }
    if (!changed) // the same result again (another machine's copy): already said
        return;
    saveStats();
    log('skill', (view >>> 16 === 0xFFFF ? 'ranked' : 'social') + ' view ' + view.toString(16).toUpperCase() + ':',
        players.sort((a, b) => b.place - a.place).map((pl) =>
            (accounts.has(pl.xuid) ? JSON.stringify(accounts.get(pl.xuid).gamertag) : 'bot ' + pl.xuid.slice(-2)) +
            ' ' + pl.mu.toFixed(2) + '>' + pl.newMu.toFixed(2) + '/' + pl.newSigma.toFixed(2) + ' w' + pl.weight +
            (pl.left ? ' left' : '')).join(', '));
}

// a result that could not be kept, once per session and reason (the journal is how a lost result gets explained)
const refusals = new Set();
function statsRefused(sid, account, why) {
    if (refusals.size > 500)
        refusals.clear();
    if (!refusals.has(sid + why)) {
        refusals.add(sid + why);
        log('stats refused: session', sid, why, 'from', JSON.stringify(account.gamertag));
    }
}

function routeStatsRead(body) {
    const xuids = (Array.isArray(body.xuids) ? body.xuids : [])
        .filter((x) => typeof x === 'string' && HEX16.test(x)).slice(0, 16).map(upper);
    rateWaitingMatches(xuids);
    const views = [];
    for (const spec of (Array.isArray(body.specs) ? body.specs : []).slice(0, 8)) {
        const viewId = spec ? Number(spec.viewId) : NaN;
        if (!Number.isInteger(viewId) || viewId < 0 || viewId > 0xffffffff)
            continue;
        const wanted = (Array.isArray(spec.columnIds) ? spec.columnIds : []).slice(0, 64).map(Number);
        const rows = [];
        for (const xuid of xuids) {
            const account = accounts.get(xuid);
            const columns = (account || isBotXuid(xuid)) && stats.has(xuid) ? stats.get(xuid)[viewId] : null;
            if (!columns)
                continue; // nothing kept: the game starts the player from zero (a bot from its profile's level)
            rows.push({
                xuid, rank: 1, rating: 0, gamertag: account ? account.gamertag : 'bot',
                columns: wanted.filter((id) => typeof columns[id] === 'number') // 3 = a double, 2 = a 64-bit integer
                    .map((id) => ({ id, type: isSkillView(viewId) ? 3 : 2, value: columns[id] })),
            });
        }
        views.push({ viewId, rows });
    }
    return [200, { views }];
}

function routeSession(req, sid, action, body) {
    const account = authAccount(req);
    switch (action) {
    case 'modify': {
        const s = sessionFor(sid);
        requireHost(account, s);
        if (body.flags !== undefined)
            s.flags = +body.flags || 0;
        if (body.publicSlots !== undefined)
            s.publicSlots = Math.min(32, Math.max(0, +body.publicSlots || 0));
        if (body.privateSlots !== undefined)
            s.privateSlots = Math.min(32, Math.max(0, +body.privateSlots || 0));
        if (typeof body.qosEnabled === 'boolean')
            s.qosEnabled = body.qosEnabled;
        return [200, {}];
    }
    case 'properties': {
        const s = sessionFor(sid);
        requireHost(account, s);
        propsMap(body.properties, s.properties);
        propsMap(body.contexts, s.contexts);
        return [200, {}];
    }
    case 'join': {
        const s = sessionFor(sid);
        const incoming = (Array.isArray(body.players) ? body.players : [])
            .filter((p) => p && HEX16.test(p.xuid || '')).slice(0, 32);
        const f = filled(s);
        let pub = f.pub, priv = f.priv;
        for (const p of incoming) {
            const xuid = upper(p.xuid);
            if (s.members.has(xuid))
                continue;
            p.private ? priv++ : pub++;
        }
        if (pub > s.publicSlots || priv > s.privateSlots)
            throw new HttpError(409, 'full', 'The session is full.');
        for (const p of incoming)
            if (!s.members.has(upper(p.xuid)))
                s.members.set(upper(p.xuid), !!p.private);
        matchPlayers(sid, incoming.map((p) => upper(p.xuid)));
        return [200, {}];
    }
    case 'leave': {
        const s = sessions.get(sid);
        if (s && Array.isArray(body.xuids))
            for (const x of body.xuids)
                s.members.delete(upper(x));
        return [200, {}];
    }
    case 'start':
    case 'end': {
        const s = sessionFor(sid);
        requireHost(account, s);
        s.state = action === 'start' ? 'in_game' : 'lobby';
        return [200, {}];
    }
    case 'migrate': {
        const s = sessionFor(sid);
        requireHost(account, s);
        // cross-play: another port's game may not take a match from a host that is still there (one that lost sight
        // of the host takes it otherwise, and the host's own calls then fail); a host that has gone is replaced. Only
        // a host whose game names itself (X-Halo3-Client) is kept: a game from before cross-play is left as it was.
        if (account.xuid !== s.hostXuid && account.xuid !== s.ownerXuid && online(s.hostXuid) &&
            clientFor(s.hostXuid).named && clientFor(account.xuid).port !== clientFor(s.hostXuid).port)
            throw new HttpError(409, 'host_present', 'The host is still in this session.');
        const hostXuid = upper(body.hostXuid || account.xuid);
        hostFields(s, body);
        s.hostXuid = hostXuid;
        s.ownerXuid = account.xuid;
        matchPlayers(sid, [hostXuid, account.xuid], [hostXuid, account.xuid]);
        return [200, {}];
    }
    case 'arbitration': {
        const s = sessionFor(sid);
        const machines = new Map();
        for (const xuid of s.members.keys()) {
            const p = players.get(xuid) || players.get(sponsorOf(xuid));
            if (!p)
                continue; // never emit a machine id of zero
            if (!machines.has(p.machineId))
                machines.set(p.machineId, []);
            const list = machines.get(p.machineId);
            if (list.length < 16)
                list.push(xuid);
        }
        const out = [...machines].slice(0, 16).map(([machineId, list]) => ({ machineId, players: list }));
        return [200, { totalPlayers: out.reduce((n, m) => n + m.players.length, 0), machines: out }];
    }
    case 'stats': {
        // the session itself may be gone by now; what counts is who was in it
        const match = matches.get(sid);
        if (!match || !match.players.has(account.xuid)) {
            statsRefused(sid, account, match ? 'was not in that session' : 'session not known');
            throw match ? new HttpError(403, 'forbidden', 'Not your session.')
                : new HttpError(404, 'not_found', 'No such session.');
        }
        // people with an account here who were in this session (not guests), and the bots, from their host only
        const xuid = upper(body.xuid || '');
        if (xuid === '0000000000000000' && match.hosts.has(account.xuid))
            noteSkillSettings(match, body); // the match's own numbers, for no player
        else if (accounts.has(xuid) ? match.players.has(xuid) : isBotXuid(xuid) && match.hosts.has(account.xuid))
            writeStats(match, xuid, body);
        return [200, {}];
    }
    case 'bots': {
        // Halo 3 Online's host: how many of its bots the session has now, so other ports' searches pass it by
        const s = sessionFor(sid);
        requireHost(account, s);
        s.bots = Math.min(32, Math.max(0, Math.floor(+body.count) || 0));
        return [200, {}];
    }
    default:
        throw new HttpError(404, 'not_found', 'No such route.');
    }
}

function propNum(map, id) {
    const p = map.get(id);
    if (!p)
        return null;
    const v = +p.value;
    return Number.isFinite(v) ? v : null;
}

// Skill preference for matchmaking search ranking: never excludes a session (widening must always find open lobbies),
// but puts lobbies inside the query's requested [min_skill, max_skill] first and prefers closer skill bands over
// distant ones while keeping fuller lobbies ahead within the same band.
function searchSkillRank(want, props) {
    const qMin = propNum(want, '10000047'), qMax = propNum(want, '10000048');
    const qAvgMin = propNum(want, '10000049'), qAvgMax = propNum(want, '1000004A');
    const qMuMin = propNum(want, '5000004E'), qMuMax = propNum(want, '5000004F');
    const sA = propNum(props, '1000002B'), sB = propNum(props, '1000002C');
    const sAvg = propNum(props, '1000002D'), sMu = propNum(props, '5000002A');
    let inRange = 1;
    if (qMin !== null && qMax !== null) {
        if (sA !== null && sB !== null) {
            const lo = Math.min(sA, sB), hi = Math.max(sA, sB);
            inRange = lo >= qMin && hi <= qMax ? 1 : 0;
        } else if (sAvg !== null) {
            inRange = sAvg >= qMin && sAvg <= qMax ? 1 : 0;
        }
    }
    let dist = 0;
    if (qAvgMin !== null && qAvgMax !== null && sAvg !== null) {
        dist = Math.abs(sAvg - (qAvgMin + qAvgMax) / 2);
    } else if (qMuMin !== null && qMuMax !== null && sMu !== null) {
        dist = Math.abs(sMu - (qMuMin + qMuMax) / 2) * 8.3333;
    } else if (qMin !== null && qMax !== null && (qMin > 1 || qMax < 50)) {
        const ref = sAvg !== null ? sAvg : (sA !== null && sB !== null ? (sA + sB) / 2 : null);
        if (ref !== null)
            dist = ref < qMin ? qMin - ref : ref > qMax ? ref - qMax : Math.abs(ref - (qMin + qMax) / 2);
    }
    return [inRange, Math.floor(dist / 10), dist];
}

// Matchmaking search: same hopper and game type/mode, room for the searching party, a host that is online and
// answering QoS probes. Closer-skill lobbies come first (in-range, then skill band), fuller lobbies first within a
// band, and out-of-range lobbies are still returned after closer ones so high-skill players can always widen.
function routeSearch(req, body) {
    const account = authAccount(req);
    const want = propsMap(body.properties);
    const wantCtx = propsMap(body.contexts);
    const numUsers = Math.max(1, +body.numUsers || 1);
    let maxResults = +body.maxResults || 50;
    if (maxResults < 1 || maxResults > 50)
        maxResults = 50;
    const exclude = upper(body.excludeXuid || account.xuid);
    const EXACT = ['10000015', '10000030', '10000037', '10000038', '10000039'];
    const me = clientFor(account.xuid);
    const results = [];
    for (const s of sessions.values()) {
        if (!(s.flags & 0x08) || !s.qosEnabled || !online(s.hostXuid))
            continue;
        if (s.hostXuid === exclude || s.members.has(exclude))
            continue;
        // cross-play: only games that can play together, and never another port's game into Halo 3 Online's bots
        // (they are players only Halo 3 Online's game knows how to play with)
        if (!canMeet(me, clientFor(s.hostXuid)) || (me.port !== OURS && s.bots > 0))
            continue;
        if (s.state === 'in_game' && (s.flags & 0x400))
            continue;
        const sum = summary(s);
        if (sum.openPublicSlots < numUsers)
            continue;
        let ok = true;
        for (const [id, c] of wantCtx) {
            const have = s.contexts.get(id);
            if (have && +have.value !== +c.value)
                ok = false;
        }
        for (const id of EXACT) {
            const w = want.get(id), have = s.properties.get(id);
            if (w && have && +w.value !== +have.value)
                ok = false;
        }
        // the hopper must match exactly: a session without one is not a matchmaking lobby for it
        if (want.has('10000015') && !s.properties.has('10000015'))
            ok = false;
        if (ok) {
            const [inRange, band, dist] = searchSkillRank(want, s.properties);
            results.push([inRange, band, sum.filledPublicSlots + sum.filledPrivateSlots, dist, Math.random(), sum]);
        }
    }
    results.sort((a, b) => b[0] - a[0] || a[1] - b[1] || b[2] - a[2] || a[3] - b[3] || a[4] - b[4]);
    return [200, { sessions: results.slice(0, maxResults).map((r) => r[5]) }];
}

// ---------------------------------------------------------------------------------------------------------------
// friends and game invites. A refusal here is never a 404: the game takes a 404 on these routes to mean that the
// server has none of them, and stops asking.

const INVITE_TTL_MS = 10 * 60000; // a lobby an invite names does not wait long
const MAX_INVITES = 8; // the game keeps the newest 8
// xuid -> the game invites waiting for that player, oldest first:
// { id, from, fromGamertag, sessionClass, session, expires }. Not kept across a restart.
const invitesTo = new Map();

const areFriends = (a, b) => friendsOf.has(a) && friendsOf.get(a).has(b);
const friendCount = (xuid) => (friendsOf.has(xuid) ? friendsOf.get(xuid).size : 0);

// A number that changes whenever a player's friends do (and with a restart of this server): the game reads its
// friends list again when the poll shows another one. It fits 31 bits.
const STAMP_BASE = (Math.floor(Date.now() / 1000) % 0x100000) * 0x400;
const friendChanges = new Map(); // xuid -> how many times its friends changed since the start
const friendsStamp = (xuid) => STAMP_BASE + ((friendChanges.get(xuid) || 0) % 0x400);
const friendsChanged = (...xuids) => xuids.forEach((x) => friendChanges.set(x, (friendChanges.get(x) || 0) + 1));

function makeFriends(a, b) {
    for (const [x, y] of [[a, b], [b, a]]) {
        if (!friendsOf.has(x))
            friendsOf.set(x, new Set());
        friendsOf.get(x).add(y);
        if (requestsTo.has(x))
            requestsTo.get(x).delete(y);
    }
    friendsChanged(a, b);
    saveFriends();
}

function inMatch(xuid) {
    for (const s of sessions.values())
        if (s.state === 'in_game' && (s.hostXuid === xuid || s.members.has(xuid)))
            return true;
    return false;
}

const named = (xuid) => ({ xuid, gamertag: accounts.get(xuid).gamertag });

// the friend requests waiting for `xuid`'s answer, newest first
function requestsFor(xuid) {
    return [...(requestsTo.get(xuid) || [])].filter(([from]) => accounts.has(from))
        .sort((a, b) => b[1] - a[1]).map(([from]) => named(from));
}

// The sessions `xuid` is in (hosting or a member), not yet ended
function sessionsOf(xuid) {
    const ids = new Set();
    for (const [sid, s] of sessions)
        if (s.hostXuid === xuid || s.members.has(xuid))
            ids.add(sid);
    return ids;
}

function routeFriends(req) {
    const me = authAccount(req).xuid;
    const mine = sessionsOf(me);
    const friends = [...(friendsOf.get(me) || [])].filter((x) => accounts.has(x)).map((x) => {
        const on = !!online(x);
        const friend = { ...named(x), online: on, state: !on ? 'offline' : inMatch(x) ? 'in_game' : 'online' };
        const p = on && players.get(x);
        if (p && p.activity) { // what they are doing, as their game said; a match's clock as of now
            friend.activity = p.activity;
            if (p.matchStarted)
                friend.matchSeconds = Math.max(0, Math.floor((now() - p.matchStarted) / 1000));
            if (p.look)
                friend.look = p.look;
        }
        const g = on && (stats.get(x) || {})[1];
        if (g) { // what their rank is worked out from (as the website shows it), for games that send no look
            friend.exp = statNumber(g[4]);
            friend.expPenalty = statNumber(g[5]);
            friend.highestSkill = statNumber(g[7]);
        }
        if (on && mine.size && [...sessionsOf(x)].some((sid) => mine.has(sid)))
            friend.withYou = true; // in a session with this player (their lobby or match)
        return friend;
    });
    friends.sort((a, b) => (b.online - a.online) || a.gamertag.localeCompare(b.gamertag));
    const sent = [];
    for (const [to, asked] of requestsTo)
        if (asked.has(me) && accounts.has(to))
            sent.push(named(to));
    return [200, { friends, requests: requestsFor(me), sent }];
}

// friend requests sent per account: 20 an hour
const requestTimes = new Map();
function requestAllowed(xuid) {
    const list = (requestTimes.get(xuid) || []).filter((t) => now() - t < 3600000);
    if (list.length >= 20)
        return false;
    list.push(now());
    requestTimes.set(xuid, list);
    return true;
}

// the account a body names, by "xuid" or by "gamertag"
function namedAccount(body) {
    if (typeof body.xuid === 'string' && HEX16.test(body.xuid))
        return accounts.get(upper(body.xuid)) || null;
    if (typeof body.gamertag === 'string')
        return byName.get(body.gamertag.trim().toLowerCase()) || null;
    return null;
}

function routeFriendAction(req, action, body) {
    const me = authAccount(req);
    const other = namedAccount(body);
    if (!other)
        throw new HttpError(422, 'unknown_player', 'No player has that gamertag.');
    if (other.xuid === me.xuid)
        throw new HttpError(422, 'self', 'That is your own gamertag.');
    const answer = (status) => [200, { status, xuid: other.xuid, gamertag: other.gamertag }];
    const asked = requestsTo.get(me.xuid); // who asked me
    const room = () => {
        if (friendCount(me.xuid) >= MAX_FRIENDS)
            throw new HttpError(409, 'full', 'Your friends list is full.');
        if (friendCount(other.xuid) >= MAX_FRIENDS)
            throw new HttpError(409, 'full', `${other.gamertag}'s friends list is full.`);
    };
    switch (action) {
    case 'request': {
        if (areFriends(me.xuid, other.xuid))
            return answer('friends');
        room();
        if (asked && asked.has(other.xuid)) { // they asked first: this is the answer
            makeFriends(me.xuid, other.xuid);
            log('friends', JSON.stringify(me.gamertag), 'and', JSON.stringify(other.gamertag));
            return answer('friends');
        }
        if (!requestsTo.has(other.xuid))
            requestsTo.set(other.xuid, new Map());
        const theirs = requestsTo.get(other.xuid);
        if (!theirs.has(me.xuid)) {
            if (theirs.size >= MAX_REQUESTS)
                throw new HttpError(409, 'busy', `${other.gamertag} has too many friend requests waiting.`);
            if (!requestAllowed(me.xuid))
                throw new HttpError(429, 'rate_limited', 'Too many friend requests. Try again later.');
            theirs.set(me.xuid, now());
            saveFriends();
        }
        return answer('requested');
    }
    case 'answer': {
        if (!asked || !asked.has(other.xuid))
            throw new HttpError(409, 'no_request', 'That friend request is no longer waiting.');
        if (body.accepted !== true) {
            asked.delete(other.xuid);
            saveFriends();
            return answer('declined');
        }
        room();
        makeFriends(me.xuid, other.xuid);
        log('friends', JSON.stringify(me.gamertag), 'and', JSON.stringify(other.gamertag));
        return answer('friends');
    }
    case 'remove': { // a friend, or a request either of the two sent
        for (const [x, y] of [[me.xuid, other.xuid], [other.xuid, me.xuid]]) {
            if (friendsOf.has(x))
                friendsOf.get(x).delete(y);
            if (requestsTo.has(x))
                requestsTo.get(x).delete(y);
            if (invitesTo.has(x))
                invitesTo.set(x, invitesTo.get(x).filter((i) => i.from !== y));
        }
        friendsChanged(me.xuid, other.xuid);
        saveFriends();
        return answer('removed');
    }
    default:
        throw new HttpError(404, 'not_found', 'No such route.');
    }
}

const waitingInvites = (xuid) => (invitesTo.get(xuid) || []).filter((i) => i.expires > now());

function routeInvites(req, action, body) {
    const me = authAccount(req);
    switch (action) {
    case 'send': {
        const session = body.session || {};
        const sessionClass = +body.sessionClass;
        if (!HEX16.test(session.sessionId || '') || (sessionClass !== 1 && sessionClass !== 2) ||
            typeof session.xnaddr !== 'string' || Buffer.from(session.xnaddr, 'base64').length !== 36 ||
            typeof session.xnkey !== 'string' || Buffer.from(session.xnkey, 'base64').length !== 16)
            throw new HttpError(400, 'invalid', 'The invite names no lobby.');
        const to = new Set((Array.isArray(body.to) ? body.to : []).slice(0, 16)
            .filter((x) => typeof x === 'string' && HEX16.test(x)).map(upper));
        let sent = 0;
        for (const xuid of to) {
            if (!areFriends(me.xuid, xuid))
                continue;
            // one invite from a player at a time: a new one replaces the one before
            const list = waitingInvites(xuid).filter((i) => i.from !== me.xuid);
            list.push({
                id: crypto.randomBytes(12).toString('hex'), from: me.xuid, fromGamertag: me.gamertag, sessionClass,
                session: { sessionId: upper(session.sessionId), xnaddr: session.xnaddr, xnkey: session.xnkey },
                expires: now() + INVITE_TTL_MS,
            });
            invitesTo.set(xuid, list.slice(-MAX_INVITES));
            sent++;
        }
        if (!sent)
            throw new HttpError(403, 'not_friends', 'Game invites go to friends only.');
        return [200, { sent }];
    }
    case 'poll':
        // what waits for this player: the game invites, and the friend requests (the game announces a new one)
        return [200, {
            invites: waitingInvites(me.xuid).map(({ expires, ...invite }) => invite), requests: requestsFor(me.xuid),
            friendsStamp: friendsStamp(me.xuid),
        }];
    case 'ack':
        if (invitesTo.has(me.xuid))
            invitesTo.set(me.xuid, invitesTo.get(me.xuid).filter((i) => i.id !== body.id));
        return [200, {}];
    default:
        throw new HttpError(404, 'not_found', 'No such route.');
    }
}

// ---------------------------------------------------------------------------------------------------------------
// website (halo3online.net): read-only and public. Gamertags and their numbers only: never a token, a xuid, a
// session or an address. Rank and grade are worked out by the website from EXP and highest skill, as the game does.

const statNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const statDate = (v) => (statNumber(v) > 0 ? new Date(v * 1000).toISOString() : null); // the game writes Unix seconds

function serviceRecord(account) {
    const views = stats.get(account.xuid) || {};
    const g = views[1] || {}, custom = views[3] || {};
    const playlists = Object.entries(views)
        .filter(([id]) => statRules(+id) === PLAYLIST_STATS)
        .map(([id, v]) => ({ view: +id, played: statNumber(v[2]), completed: statNumber(v[1]), won: statNumber(v[3]),
            skill: statNumber(v[4]) }))
        .filter((v) => v.played > 0)
        .sort((a, b) => b.played - a.played);
    return {
        gamertag: account.gamertag,
        joined: account.created || null,
        online: !!online(account.xuid),
        exp: statNumber(g[4]),
        expPenalty: statNumber(g[5]),
        highestSkill: statNumber(g[7]),
        firstPlayed: statDate(g[6]),
        lastPlayed: statDate(g[8]),
        ranked: { played: statNumber(g[10]), completed: statNumber(g[9]), won: statNumber(g[11]) },
        social: { played: statNumber(g[13]), completed: statNumber(g[12]), won: statNumber(g[14]) },
        custom: { completed: statNumber(custom[1]), won: statNumber(custom[3]) },
        playlists,
        // [{ id, earned: ISO date }], oldest first; the website has the names, pictures and gamerscore
        achievements: Object.entries(achievementsOf.get(account.xuid) || {})
            .map(([id, t]) => ({ id: +id, earned: new Date(t * 1000).toISOString() }))
            .sort((a, b) => a.earned.localeCompare(b.earned) || a.id - b.id),
        career: careerRecord(careers.get(account.xuid)),
    };
}

// From the games whose results came (routeGameResult); null before the first. medals: { the game's medal name ->
// count }; weapons: [{ id: damage reporting type, kills, deaths, headshots }], most kills first; recent: newest first.
function careerRecord(c) {
    if (!c)
        return null;
    return {
        games: c.games, won: c.won, tied: c.tied, kills: c.kills, deaths: c.deaths, assists: c.assists,
        betrayals: c.betrayals, suicides: c.suicides, headshots: c.headshots, bestSpree: c.bestSpree, score: c.score,
        medals: c.medals,
        weapons: Object.entries(c.weapons).map(([id, [kills, deaths, headshots]]) => ({ id: +id, kills, deaths, headshots }))
            .sort((a, b) => b.kills - a.kills || b.headshots - a.headshots || a.id - b.id),
        recent: c.recent,
    };
}

// ---------------------------------------------------------------------------------------------------------------
// opt-in community bot telemetry (Tier 1 summaries + Tier 2 gzipped BREC recordings)

const BOT_TELEMETRY_DIR = path.join(DATA_DIR, 'bot_telemetry');
const BOT_SUMMARIES_DIR = path.join(BOT_TELEMETRY_DIR, 'summaries');
const BOT_RECORDINGS_DIR = path.join(BOT_TELEMETRY_DIR, 'recordings');
const botTelemetryLast = new Map(); // xuid -> timestamp ms
const botRecordingLast = new Map(); // xuid -> timestamp ms

function botPlayerHash(xuid) {
    return crypto.createHmac('sha256', ticketKey).update('bot-telemetry:' + xuid).digest('hex').slice(0, 16);
}

// Authoritative server-side TrueSkill stamp derived strictly from stored server stats (never client-supplied).
function botTrueSkillStamp(xuid) {
    const views = stats.get(xuid) || {};
    const g = views[1] || {};
    const highestSkill = Math.max(0, Math.min(50, statNumber(g[7])));
    const exp = statNumber(g[4]);
    const rankedGames = statNumber(g[10]);
    const socialGames = statNumber(g[13]);
    let bestMu = null, bestSigma = null, bestScore = -Infinity, ratedPlaylists = 0;
    for (const [vidStr, cols] of Object.entries(views)) {
        const vid = Number(vidStr);
        const hi = vid >>> 16;
        if ((hi !== 0xFFFF && hi !== 0xFFFE) || !cols)
            continue;
        const mu = cols[MU_COLUMN], sigma = cols[SIGMA_COLUMN];
        if (typeof mu !== 'number' || typeof sigma !== 'number' || !Number.isFinite(mu) || !Number.isFinite(sigma))
            continue;
        ratedPlaylists++;
        const score = mu - 2 * sigma + (hi === 0xFFFF ? 0.001 : 0);
        if (score > bestScore) {
            bestScore = score;
            bestMu = Math.round(mu * 1000) / 1000;
            bestSigma = Math.round(sigma * 1000) / 1000;
        }
    }
    const estimatedSkill = bestMu !== null ? Math.max(1, Math.min(50, Math.round(8.33 * (bestMu - 2 * bestSigma)))) : 0;
    const effectiveSkill = Math.max(highestSkill, estimatedSkill);
    let skillBand = 'unranked';
    if (effectiveSkill >= 45)
        skillBand = '45-50';
    else if (effectiveSkill >= 35)
        skillBand = '35-44';
    else if (effectiveSkill >= 25)
        skillBand = '25-34';
    else if (effectiveSkill >= 15)
        skillBand = '15-24';
    else if (effectiveSkill >= 1)
        skillBand = '1-14';
    return { highestSkill, effectiveSkill, skillBand, bestMu, bestSigma, ratedPlaylists, rankedGames, socialGames, exp };
}

function ensureBotTelemetryDirs() {
    fs.mkdirSync(BOT_SUMMARIES_DIR, { recursive: true });
    fs.mkdirSync(BOT_RECORDINGS_DIR, { recursive: true });
}

function pruneBotDataBudget() {
    if (BOT_DATA_MAX_BYTES <= 0)
        return;
    let total = 0;
    const summaryFiles = [];
    try {
        for (const name of fs.readdirSync(BOT_SUMMARIES_DIR)) {
            const p = path.join(BOT_SUMMARIES_DIR, name);
            const st = fs.statSync(p);
            if (st.isFile()) {
                total += st.size;
                summaryFiles.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
            }
        }
    } catch { /* directory may not exist yet */ }

    const recItems = [];
    const mapCounts = new Map();
    try {
        for (const name of fs.readdirSync(BOT_RECORDINGS_DIR)) {
            if (!name.endsWith('.rec.gz'))
                continue;
            const recPath = path.join(BOT_RECORDINGS_DIR, name);
            const metaPath = recPath.slice(0, -7) + '.meta.json';
            let recSt;
            try { recSt = fs.statSync(recPath); } catch { continue; }
            let metaSize = 0, meta = null;
            try {
                const mSt = fs.statSync(metaPath);
                metaSize = mSt.size;
                meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            } catch { /* sidecar missing or corrupt */ }
            const bytes = recSt.size + metaSize;
            total += bytes;
            const mapId = meta && Number.isInteger(meta.mapId) ? meta.mapId : -1;
            mapCounts.set(mapId, (mapCounts.get(mapId) || 0) + 1);
            recItems.push({
                recPath, metaPath, bytes, mtimeMs: recSt.mtimeMs, mapId,
                effectiveSkill: meta && meta.trueskill ? (+meta.trueskill.effectiveSkill || 0) : 0,
                engine: meta && Number.isInteger(meta.engine) ? meta.engine : 2,
            });
        }
    } catch { /* directory may not exist yet */ }

    if (total <= BOT_DATA_MAX_BYTES)
        return;

    // Priority retention: protect high-TrueSkill players, objective modes (non-Slayer), and underrepresented maps.
    for (const item of recItems) {
        const rareMap = (mapCounts.get(item.mapId) || 0) <= 3 ? 30 : 0;
        const objective = item.engine !== 2 ? 40 : 0; // engine 2 == Slayer
        item.priority = item.effectiveSkill * 4 + objective + rareMap;
    }
    recItems.sort((a, b) => a.priority - b.priority || a.mtimeMs - b.mtimeMs);

    for (const item of recItems) {
        if (total <= BOT_DATA_MAX_BYTES)
            break;
        try { fs.unlinkSync(item.recPath); } catch { /* ignore */ }
        try { fs.unlinkSync(item.metaPath); } catch { /* ignore */ }
        total -= item.bytes;
        const prev = mapCounts.get(item.mapId) || 1;
        mapCounts.set(item.mapId, Math.max(0, prev - 1));
    }

    if (total > BOT_DATA_MAX_BYTES) {
        summaryFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const sf of summaryFiles) {
            if (total <= BOT_DATA_MAX_BYTES)
                break;
            try { fs.unlinkSync(sf.path); } catch { /* ignore */ }
            total -= sf.size;
        }
    }
}

function clampArray(v, maxLen) {
    return Array.isArray(v) ? v.slice(0, maxLen) : [];
}

function routeBotTelemetry(req, body) {
    const account = authAccount(req);
    const now = Date.now();
    const last = botTelemetryLast.get(account.xuid) || 0;
    if (BOT_TELEMETRY_MIN_INTERVAL_MS > 0 && now - last < BOT_TELEMETRY_MIN_INTERVAL_MS)
        throw new HttpError(429, 'rate_limited', 'Telemetry upload rate limited.');
    if (!body || body.version !== 1)
        throw new HttpError(400, 'invalid', 'Expected telemetry version 1.');
    const mapId = Math.trunc(Number(body.mapId));
    const engine = Math.trunc(Number(body.engine));
    const durationSec = Math.trunc(Number(body.durationSec));
    if (!Number.isInteger(mapId) || mapId < 0 || mapId > 1000000)
        throw new HttpError(400, 'invalid', 'Invalid mapId.');
    if (!Number.isInteger(engine) || engine < 0 || engine > 32)
        throw new HttpError(400, 'invalid', 'Invalid engine.');
    if (!Number.isInteger(durationSec) || durationSec < 60 || durationSec > 14400)
        throw new HttpError(400, 'invalid', 'Match duration out of range (60..14400 s).');
    const layoutHash = typeof body.layoutHash === 'string'
        ? body.layoutHash.slice(0, 16)
        : (Number.isFinite(Number(body.layoutHash)) ? Math.trunc(Number(body.layoutHash)) >>> 0 : 0);

    const stamp = botTrueSkillStamp(account.xuid);
    const playerHash = botPlayerHash(account.xuid);
    const hs = body.hotspots && typeof body.hotspots === 'object' ? body.hotspots : {};
    const record = {
        version: 1,
        receivedAt: new Date(now).toISOString(),
        playerHash,
        client: clientOf(req),
        trueskill: stamp,
        mapId,
        layoutHash,
        engine,
        durationSec,
        teamGame: !!body.teamGame,
        authority: !!body.authority,
        players: Math.max(0, Math.min(16, Math.trunc(Number(body.players) || 0))),
        humans: Math.max(0, Math.min(16, Math.trunc(Number(body.humans) || 0))),
        bots: Math.max(0, Math.min(16, Math.trunc(Number(body.bots) || 0))),
        combat: body.combat && typeof body.combat === 'object' ? body.combat : {},
        topNodes: clampArray(body.topNodes, 128),
        usedLinks: clampArray(body.usedLinks, 256),
        hotspots: {
            falls: clampArray(hs.falls, 64),
            stuck: clampArray(hs.stuck, 64),
            flips: clampArray(hs.flips, 32),
            doubts: clampArray(hs.doubts, 64),
        },
    };
    const line = JSON.stringify(record) + '\n';
    if (Buffer.byteLength(line) > 65536)
        throw new HttpError(413, 'payload_too_large', 'Telemetry summary too large.');

    ensureBotTelemetryDirs();
    fs.appendFileSync(path.join(BOT_SUMMARIES_DIR, `m${mapId}_e${engine}.ndjson`), line, 'utf8');
    botTelemetryLast.set(account.xuid, now);
    pruneBotDataBudget();
    return [200, { ok: true, skillBand: stamp.skillBand }];
}

function routeBotRecording(req, rawBuf) {
    const account = authAccount(req);
    const now = Date.now();
    const last = botRecordingLast.get(account.xuid) || 0;
    if (BOT_TELEMETRY_MIN_INTERVAL_MS > 0 && now - last < BOT_TELEMETRY_MIN_INTERVAL_MS)
        throw new HttpError(429, 'rate_limited', 'Recording upload rate limited.');
    if (!Buffer.isBuffer(rawBuf) || rawBuf.length < 44)
        throw new HttpError(400, 'invalid', 'Recording payload too small.');
    if (rawBuf.length > BOT_RECORDING_MAX_BYTES)
        throw new HttpError(413, 'payload_too_large', 'Recording exceeds 1.5 MB limit.');

    const enc = String(req.headers['content-encoding'] || '').trim().toLowerCase();
    let raw, gzBuf;
    if (enc === 'gzip') {
        try {
            raw = zlib.gunzipSync(rawBuf, { maxOutputLength: BOT_RECORDING_MAX_RAW_BYTES });
        } catch {
            throw new HttpError(400, 'invalid', 'Invalid or oversized gzip stream.');
        }
        gzBuf = rawBuf;
    } else if (!enc || enc === 'identity') {
        raw = rawBuf;
        gzBuf = zlib.gzipSync(rawBuf);
    } else {
        throw new HttpError(415, 'unsupported_encoding', 'Only gzip or raw BREC recordings are accepted.');
    }

    if (raw.length < 44 || raw.readUInt32LE(0) !== 0x43455242)
        throw new HttpError(400, 'invalid', 'Missing BREC magic header.');
    const version = raw.readUInt16LE(4);
    const headerSize = raw.readUInt16LE(6);
    if (version !== 1 || headerSize < 44 || headerSize > raw.length)
        throw new HttpError(400, 'invalid', 'Unsupported BREC version or header.');
    const mapId = raw.readInt32LE(8);
    const layoutHash = raw.readUInt32LE(12);
    const engine = raw.readInt32LE(16);
    const started = raw.readInt32LE(20);
    const teamGame = raw.readUInt8(26) !== 0;
    const authority = raw.readUInt8(27) !== 0;
    if (mapId < 0 || mapId > 1000000 || engine < 0 || engine > 32)
        throw new HttpError(400, 'invalid', 'Invalid BREC map or engine.');

    const durationHeader = Math.trunc(Number(req.headers['x-bot-duration'] || 0));
    const durationSec = Number.isFinite(durationHeader) ? Math.max(0, Math.min(14400, durationHeader)) : 0;
    const stamp = botTrueSkillStamp(account.xuid);
    const playerHash = botPlayerHash(account.xuid);
    const tag = `${now}_${playerHash}_m${mapId}_e${engine}_${crypto.randomBytes(3).toString('hex')}`;
    const meta = {
        version: 1,
        receivedAt: new Date(now).toISOString(),
        playerHash,
        client: clientOf(req),
        trueskill: stamp,
        mapId,
        layoutHash,
        engine,
        started,
        teamGame,
        authority,
        durationSec,
        compressedBytes: gzBuf.length,
        uncompressedBytes: raw.length,
    };

    ensureBotTelemetryDirs();
    fs.writeFileSync(path.join(BOT_RECORDINGS_DIR, tag + '.rec.gz'), gzBuf);
    fs.writeFileSync(path.join(BOT_RECORDINGS_DIR, tag + '.meta.json'), JSON.stringify(meta), 'utf8');
    botRecordingLast.set(account.xuid, now);
    pruneBotDataBudget();
    return [200, { ok: true, bytes: gzBuf.length, skillBand: stamp.skillBand }];
}

// POST /xlive/v1/achievements {"achievements":[{"id":<n>,"earned":<unix seconds>},...]}: the signed-in player's
// earned achievements, all of them each time. Ids are the game's (1..255); a time that can't be right (before 2007 or
// in the future) becomes now. One earned already keeps its earliest time.
function routeAchievements(req, body) {
    const account = authAccount(req);
    const list = Array.isArray(body.achievements) ? body.achievements : null;
    if (!list || list.length > MAX_ACHIEVEMENTS)
        throw new HttpError(400, 'invalid', 'Expected up to 128 achievements.');
    const nowSeconds = Math.floor(Date.now() / 1000);
    const earned = { ...(achievementsOf.get(account.xuid) || {}) };
    let changed = false;
    for (const item of list) {
        const id = item && item.id;
        if (!Number.isInteger(id) || id < 1 || id > 255)
            throw new HttpError(400, 'invalid', 'Achievement ids are 1 to 255.');
        let t = Number(item.earned);
        if (!Number.isFinite(t) || t < 1167609600 || t > nowSeconds + 86400) // 2007-01-01
            t = nowSeconds;
        t = Math.floor(t);
        if (earned[id] === undefined || t < earned[id]) {
            earned[id] = t;
            changed = true;
        }
    }
    if (Object.keys(earned).length > MAX_ACHIEVEMENTS)
        throw new HttpError(400, 'invalid', 'Expected up to 128 achievements.');
    if (changed) {
        achievementsOf.set(account.xuid, earned);
        saveAchievements();
    }
    return [200, { count: Object.keys(earned).length }];
}

function routeWeb(p, url) {
    if (p === '/web/v1/players') {
        // gamertag search: names that start with the text first, then names that contain it
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 16);
        if (!q)
            return [200, { players: [] }];
        const found = [...accounts.values()]
            .map((a) => ({ a, at: a.gamertag.toLowerCase().indexOf(q) }))
            .filter((x) => x.at >= 0 && !offensiveGamertag(x.a.gamertag))
            .sort((x, y) => (x.at > 0) - (y.at > 0) || x.a.gamertag.localeCompare(y.a.gamertag))
            .slice(0, 8)
            .map((x) => ({ gamertag: x.a.gamertag, hasStats: stats.has(x.a.xuid) }));
        return [200, { players: found }];
    }
    const pm = /^\/web\/v1\/players\/([^/]{1,48})$/.exec(p);
    if (pm) {
        let name = '';
        try {
            name = decodeURIComponent(pm[1]).trim().toLowerCase();
        } catch { /* a broken escape finds nobody */ }
        const account = byName.get(name);
        if (!account || offensiveGamertag(account.gamertag))
            throw new HttpError(404, 'not_found', 'No player with that gamertag.');
        return [200, serviceRecord(account)];
    }
    if (p === '/web/v1/leaderboard') {
        const rows = [];
        for (const [xuid, views] of stats) {
            const account = accounts.get(xuid);
            const g = views[1] || {}, custom = views[3] || {};
            const games = { ranked: statNumber(g[10]), social: statNumber(g[13]), custom: statNumber(custom[1]) };
            const played = games.ranked + games.social + games.custom;
            if (!account || !played || offensiveGamertag(account.gamertag))
                continue; // only players who have played a game
            rows.push({
                gamertag: account.gamertag, online: !!online(xuid), exp: statNumber(g[4]), expPenalty: statNumber(g[5]),
                highestSkill: statNumber(g[7]), played, games, lastPlayed: statDate(g[8]),
            });
        }
        rows.sort((a, b) => (b.exp - b.expPenalty) - (a.exp - a.expPenalty) || b.highestSkill - a.highestSkill ||
            b.played - a.played || a.gamertag.localeCompare(b.gamertag));
        return [200, { players: rows.slice(0, 100), total: rows.length }];
    }
    throw new HttpError(404, 'not_found', 'No such route.');
}

function storageAddress(req) {
    if (PUBLIC_IP)
        return Promise.resolve(PUBLIC_IP);
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').replace(/:\d+$/, '');
    if (net.isIPv4(host))
        return Promise.resolve(host);
    return new Promise((resolve) => dns.lookup(host, { family: 4 }, (err, address) => resolve(err ? '' : address)));
}

async function handleApi(req, res, raw) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const P = p.toUpperCase();
    let body = {};
    if (raw.length) {
        try {
            body = JSON.parse(raw);
        } catch {
            throw new HttpError(400, 'invalid', 'Malformed JSON.');
        }
        if (!body || typeof body !== 'object')
            body = {};
    }
    const version = +(req.headers['x-halo3-protocol-version'] || PROTOCOL_VERSION);
    const T = `/xlive/v1/titles/${TITLE}`;
    const m = req.method;

    if (m === 'GET' && p.startsWith('/web/'))
        return routeWeb(p, url);
    if (m === 'GET' && p === '/status') {
        const notice = activeNotice();
        return [200, {
            playersOnline: [...players.values()].filter((x) => online(x.xuid)).length,
            sessions: sessions.size, relayConsoles: relayByMac.size, accounts: accounts.size,
            dataThisMonthMB: Math.round(usage.bytes / 10485.76) / 100, monthlyLimitMB: MONTHLY_BYTES / 1048576,
            ...(notice ? { notice } : {}),
        }];
    }
    if (m === 'POST' && p === '/xlive/v1/accounts') {
        if (version > PROTOCOL_VERSION)
            throw new HttpError(426, 'upgrade', 'This server is older than your game.');
        return routeAccounts(req, body);
    }
    if (m === 'POST' && p === '/xlive/v1/players')
        return routePlayers(req, body);
    if (m === 'POST' && p === '/xlive/v1/relay/ticket')
        return routeRelayTicket(req);
    if (m === 'POST' && p === '/xlive/v1/achievements')
        return routeAchievements(req, body);
    if (m === 'POST' && p === '/xlive/v1/bots/telemetry')
        return routeBotTelemetry(req, body);
    if (m === 'POST' && p === '/xlive/v1/players/ports') {
        // cross-play: which game each player of a lobby plays with ("halo3online", "other"; "unknown" for an
        // xuid with no account here, such as a bot), so a Halo 3 Online host adds no bots for another port's player
        authAccount(req);
        const xuids = (Array.isArray(body.xuids) ? body.xuids : []).filter((x) => HEX16.test(String(x))).slice(0, 32);
        const ports = {};
        for (const x of xuids) {
            const xuid = upper(x);
            ports[xuid] = accounts.has(xuid) ? clientFor(xuid).port : 'unknown';
        }
        return [200, { ports }];
    }
    if (m === 'GET' && P === `${T}/SERVERS`.toUpperCase()) {
        authAccount(req);
        const address = await storageAddress(req);
        if (!address)
            throw new HttpError(503, 'unavailable', 'Title storage address unknown.');
        return [200, { servers: [{ address, port: STORAGE_PORT, flags: 0, description: '' }] }];
    }
    if (m === 'POST' && P === `${T}/SESSIONS`.toUpperCase())
        return routeCreate(req, body);
    if (m === 'POST' && P === `${T}/SESSIONS/SEARCH`.toUpperCase())
        return routeSearch(req, body);
    if (m === 'POST' && P === `${T}/STATS/READ`.toUpperCase()) {
        authAccount(req);
        return routeStatsRead(body);
    }
    const sm = new RegExp(`^${T}/sessions/([0-9A-Fa-f]{16})(?:/([a-z]+))?$`, 'i').exec(p);
    if (sm) {
        const sid = upper(sm[1]);
        if (!sm[2] && m === 'GET') {
            authAccount(req);
            return [200, full(sessionFor(sid))];
        }
        if (!sm[2] && m === 'DELETE') {
            const account = authAccount(req);
            const s = sessions.get(sid);
            if (s) {
                requireHost(account, s);
                deleteSession(sid, 'deleted by host');
            }
            return [200, {}];
        }
        if (sm[2] && m === 'POST')
            return routeSession(req, sid, sm[2].toLowerCase(), body);
    }
    if (m === 'GET' && p === '/xlive/v1/friends')
        return routeFriends(req);
    const fm = /^\/xlive\/v1\/friends\/(request|answer|remove)$/.exec(p);
    if (fm && m === 'POST')
        return routeFriendAction(req, fm[1], body);
    if (m === 'GET' && p === '/xlive/v1/invites/poll')
        return routeInvites(req, 'poll', body);
    const im = /^\/xlive\/v1\/invites\/(send|ack)$/.exec(p);
    if (im && m === 'POST')
        return routeInvites(req, im[1], body);
    throw new HttpError(404, 'not_found', 'No such route.');
}

const apiHandler = (req, res) => {
    const path0 = String(req.url || '').split('?')[0];
    const isBotRecording = req.method === 'POST' && path0 === '/xlive/v1/bots/recordings';
    const maxBytes = isBotRecording ? BOT_RECORDING_MAX_BYTES : 65536;
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) {
            tooLarge = true;
            if (!isBotRecording || size > maxBytes * 2)
                req.destroy();
        } else if (!tooLarge) {
            chunks.push(c);
        }
    });
    req.on('end', async () => {
        req.clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
        let status, body;
        try {
            if (tooLarge)
                throw new HttpError(413, 'payload_too_large', 'Request body exceeds limit.');
            if (isBotRecording)
                [status, body] = routeBotRecording(req, Buffer.concat(chunks));
            else
                [status, body] = await handleApi(req, res, Buffer.concat(chunks).toString('utf8'));
        } catch (e) {
            if (e instanceof HttpError) {
                status = e.status;
                body = e.body;
            } else {
                log('error', req.method, req.url, e.stack);
                status = 500;
                body = { error: 'server_error', detail: 'Server error.' };
            }
        }
        const text = JSON.stringify(body);
        const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) };
        if (path0 === '/status' || path0.startsWith('/web/')) {
            // public, read-only numbers the website (halo3online.net) reads from the visitor's browser
            headers['Access-Control-Allow-Origin'] = '*';
            headers['Cache-Control'] = 'public, max-age=30';
        }
        res.writeHead(status, headers);
        res.end(text);
        countOut(text.length + 120);
        if (VERBOSE)
            log('api', req.clientIp, req.method, req.url, status);
    });
};
const api = TLS_CERT
    ? require('https').createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, apiHandler)
    : http.createServer(apiHandler);
api.keepAliveTimeout = 30000;
api.headersTimeout = 35000;

// ---------------------------------------------------------------------------------------------------------------
// H3RL UDP relay (big-endian): REGISTER/ACK tells each console its public address; PUNCH_REQUEST introduces two
// consoles so they can connect directly; DATA is forwarded unchanged when they cannot.

const RELAY_MAGIC = 0x4833524c;
const relay = dgram.createSocket('udp4');
const macHex = (b, off) => b.subarray(off, off + 6).toString('hex').toUpperCase();

function relayHeader(type, macBuf) {
    const b = Buffer.alloc(12);
    b.writeUInt32BE(RELAY_MAGIC, 0);
    b[4] = 1;
    b[5] = type;
    if (macBuf)
        macBuf.copy(b, 6);
    return b;
}

function ipv4ToU32(ip) {
    return ip.split('.').reduce((n, x) => (n * 256) + (+x), 0);
}

function sendPunchPeer(to, aboutMac, about) {
    const b = Buffer.concat([relayHeader(4, Buffer.from(aboutMac, 'hex')), Buffer.alloc(6)]);
    b.writeUInt32BE(ipv4ToU32(about.address), 12);
    b.writeUInt16BE(about.port, 16);
    relay.send(b, to.port, to.address);
    countOut(b.length);
}

const registered = (mac, rinfo) => {
    const r = relayByMac.get(mac);
    return r && r.expires > now() && r.address === rinfo.address && r.port === rinfo.port ? r : null;
};

relay.on('message', (msg, rinfo) => {
    if (msg.length < 12 || msg.readUInt32BE(0) !== RELAY_MAGIC || msg[4] !== 1 || rinfo.family !== 'IPv4')
        return;
    const type = msg[5];
    const mac = macHex(msg, 6);
    if (type === 1 && msg.length >= 30) { // REGISTER
        const xuid = msg.subarray(12, 20).toString('hex').toUpperCase();
        const n = msg.readUInt16BE(28);
        if (n > 128 || msg.length < 30 + n)
            return;
        if (!checkTicket(msg.subarray(30, 30 + n).toString('latin1'), xuid))
            return;
        relayByMac.set(mac, { xuid, address: rinfo.address, port: rinfo.port, expires: now() + RELAY_REGISTRATION_MS });
        const ack = Buffer.alloc(20);
        ack.writeUInt32BE(RELAY_MAGIC, 0);
        ack[4] = 1;
        ack[5] = 2;
        ack.writeUInt32BE(ipv4ToU32(rinfo.address), 6);
        ack.writeUInt16BE(rinfo.port, 10);
        msg.copy(ack, 12, 20, 28);
        relay.send(ack, rinfo.port, rinfo.address);
        countOut(ack.length);
    } else if (type === 3 && msg.length >= 18) { // PUNCH_REQUEST
        const from = registered(mac, rinfo);
        const targetMac = macHex(msg, 12);
        const target = relayByMac.get(targetMac);
        if (!from || !target || target.expires <= now() || targetMac === mac)
            return;
        sendPunchPeer(from, targetMac, target);
        sendPunchPeer(target, mac, from);
    } else if (type === 7 && msg.length > 18) { // DATA
        if (!registered(mac, rinfo))
            return;
        const target = relayByMac.get(macHex(msg, 12));
        if (target && target.expires > now() && relayAllowed()) {
            relay.send(msg, target.port, target.address);
            countOut(msg.length);
        }
    }
});

// ---------------------------------------------------------------------------------------------------------------
// Game results: at the end of a game its host uploads the whole carnage report (game_lsp_submit_multiplayer_result,
// tu/blamlibxbox/game_lsp_statistics.cpp) to /upload_server/stats.ashx on the title storage server, as it once did to
// Bungie.net for its service records. The body: { size, version (1), uncompressed size } as three 32-bit words, then the
// zlib-compressed file. The file is a run of BLF chunks, each a 12-byte header { type, size, major, minor } and its
// data. Four of them are read (offsets from the chunk's start; sizes the game checks at compile time):
//   mpgd  game description: teams enabled at 12, unique id at 13 (8 bytes), map name at 285 (32 UTF-16 characters)
//   mpmo  matchmaking options: playlist name at 14 (32 UTF-16 characters), ranked at 78; no name in a custom game
//   mppl  players, 0x11f0 bytes: 16 of 0x11e bytes from 16: exists at 0, the configuration from the client at 10 (its
//         name: 16 UTF-16 characters; its xuid at +0x40), standing at 0x11a, final score at 0x11c
//   mps1  statistics, 0x4190 bytes: 16 of 0x418 bytes from 16: 51 game statistics, 58 medals, 49 achievements, then
//         61 damage reporting types (one per weapon or vehicle) of { active, pad, kills, deaths, betrayals, suicides,
//         headshots }. Every statistic is a halfword holding its value in the high 15 bits.
// The PC port writes them in its own little-endian order, so a chunk type ('mppl') reads backwards; a port that keeps
// the console's memory writes them big-endian. Either is read.

// the game's medal statistics, in its order (g_game_results_medal_statistic_definitions, less "medeal-"; the last
// three are unused)
const MEDALS = ['extermination', 'perfection', 'multiple-kill-2', 'multiple-kill-3', 'multiple-kill-4',
    'multiple-kill-5', 'multiple-kill-6', 'multiple-kill-7', 'multiple-kill-8', 'multiple-kill-9', 'multiple-kill-10',
    '5-kills-in-a-row', '10-kills-in-a-row', '15-kills-in-a-row', '20-kills-in-a-row', '25-kills-in-a-row',
    '30-kills-in-a-row', 'sniper-kill-5', 'sniper-kill-10', 'shotgun-kill-5', 'shotgun-kill-10', 'collision-kill-5',
    'collision-kill-10', 'sword-kill-5', 'sword-kill-10', 'juggernaut-kill-5', 'juggernaut-kill-10', 'zombie-kill-5',
    'zombie-kill-10', 'human-kill-5', 'human-kill-10', 'human-kill-15', 'koth-kill-5', 'shotgun-kill-sword',
    'vehicle-impact-kill', 'vehicle-hijack', 'aircraft-hijack', 'deadplayer-kill', 'player-kill-spreeplayer',
    'spartanlaser-kill', 'stickygrenade-kill', 'sniper-kill', 'bashbehind-kill', 'bash-kill', 'flame-kill',
    'driver-assist-gunner', 'assault-bomb-planted', 'assault-player-kill-carrier', 'vip-player-kill-vip',
    'juggernaut-player-kill-juggernaut', 'oddball-carrier-kill-player', 'ctf-flag-captured',
    'ctf-flag-player-kill-carrier', 'ctf-flag-carrier-kill-player', 'infection-survive'];
// game statistics (e_game_results_statistic)
const STAT_WON = 2, STAT_TIED = 3, STAT_SCORE = 7, STAT_KILLS = 8, STAT_ASSISTS = 9, STAT_DEATHS = 10,
    STAT_BETRAYALS = 11, STAT_SUICIDES = 12, STAT_SPREE = 13;
const MAX_UPLOAD = 12 + 0x9ff4; // s_webstats_upload_buffer

function blfChunk(file, type, lowest, highest, le) {
    const tag = Buffer.from(le ? [...type].reverse().join('') : type, 'latin1');
    for (let at = file.indexOf(tag); at >= 0 && at + 12 <= file.length; at = file.indexOf(tag, at + 1)) {
        const size = le ? file.readInt32LE(at + 4) : file.readInt32BE(at + 4);
        if (size >= lowest && size <= highest && at + size <= file.length)
            return file.subarray(at, at + size);
    }
    return null;
}

// UTF-16 text of at most `count` characters, to its first 0
function blfText(chunk, at, count, le) {
    if (!chunk || at + count * 2 > chunk.length)
        return '';
    const raw = Buffer.from(chunk.subarray(at, at + count * 2));
    if (!le)
        raw.swap16();
    const text = raw.toString('utf16le');
    const end = text.indexOf('\0');
    return (end >= 0 ? text.slice(0, end) : text).trim();
}

function parseGameResult(body) {
    if (body.length < 16 || body.length > MAX_UPLOAD)
        return null;
    let file = null;
    for (const inflate of [zlib.inflateSync, zlib.inflateRawSync]) {
        try {
            file = inflate(body.subarray(12), { maxOutputLength: 1 << 20 });
            break;
        } catch { /* try the other */ }
    }
    if (!file)
        return null;
    const le = !!blfChunk(file, 'mppl', 0x11f0, 0x11f0, true);
    const roster = blfChunk(file, 'mppl', 0x11f0, 0x11f0, le);
    const statistics = blfChunk(file, 'mps1', 0x4190, 0x4190, le);
    if (!roster || !statistics)
        return null;
    const description = blfChunk(file, 'mpgd', 378, 1024, le);
    const options = blfChunk(file, 'mpmo', 82, 1024, le);
    const u16 = (b, at) => (le ? b.readUInt16LE(at) : b.readUInt16BE(at));
    const id = description && description.readBigUInt64LE(13) !== 0n
        ? description.subarray(13, 21).toString('hex')
        : crypto.createHash('sha256').update(statistics).digest('hex').slice(0, 16);
    const game = {
        id,
        map: blfText(description, 285, 32, le),
        playlist: blfText(options, 14, 32, le),
        ranked: !!(options && options[78]),
        teams: !!(description && description[12]),
        players: [],
    };
    for (let i = 0; i < 16; i++) {
        const p = 16 + i * 0x11e, s = 16 + i * 0x418;
        if (!roster[p])
            continue;
        const stat = (k) => u16(statistics, s + k * 2) >> 1;
        const xuid = (le ? roster.readBigUInt64LE(p + 10 + 0x40) : roster.readBigUInt64BE(p + 10 + 0x40))
            .toString(16).toUpperCase().padStart(16, '0');
        const medals = {};
        MEDALS.forEach((name, m) => {
            const n = stat(51 + m);
            if (n)
                medals[name] = n;
        });
        const weapons = {};
        for (let d = 0; d < 61; d++) {
            const at = s + 316 + d * 12;
            const kills = u16(statistics, at + 2) >> 1, deaths = u16(statistics, at + 4) >> 1;
            const headshots = u16(statistics, at + 10) >> 1;
            if (statistics[at] && (kills || deaths || headshots))
                weapons[d] = [kills, deaths, headshots];
        }
        game.players.push({
            xuid, name: blfText(roster, p + 10, 16, le), standing: roster[p + 0x11a],
            score: le ? roster.readInt16LE(p + 0x11c) : roster.readInt16BE(p + 0x11c),
            won: stat(STAT_WON) > 0, tied: stat(STAT_TIED) > 0, kills: stat(STAT_KILLS), deaths: stat(STAT_DEATHS),
            assists: stat(STAT_ASSISTS), betrayals: stat(STAT_BETRAYALS), suicides: stat(STAT_SUICIDES),
            spree: stat(STAT_SPREE), medals, weapons,
        });
    }
    return game;
}

// A game result counts once, for the players in it who have an account here, and only when it comes from the machine
// of one of those players (the storage connection has no sign-in: its address must be one a player signed in from)
// and this server saw those players in a session together. Returns why not, or null.
function routeGameResult(body, ip) {
    let game = null;
    try {
        game = parseGameResult(body);
    } catch { /* a broken file */ }
    if (!game)
        return 'not a game result';
    if (countedGames.has(game.id))
        return 'counted already';
    const seen = new Set();
    const known = game.players.filter((p) => {
        const account = accounts.get(p.xuid);
        if (seen.has(p.xuid) || !account || guestNumber(p.xuid) !== 0 || account.gamertag.toLowerCase() !== p.name.toLowerCase())
            return false;
        seen.add(p.xuid);
        return true;
    });
    if (!known.length)
        return 'no players with accounts';
    if (!known.some((p) => players.has(p.xuid) && players.get(p.xuid).ip === ip))
        return 'not sent by a player in it';
    if (![...matches.values()].some((m) => known.every((p) => m.players.has(p.xuid))))
        return 'its players were not in a session together';
    const t = now();
    countedGames.set(game.id, t);
    for (const [id, when] of countedGames)
        if (t - when > GAME_KEEP_MS)
            countedGames.delete(id);
    const at = new Date(t).toISOString();
    for (const p of known) {
        const c = careers.get(p.xuid) || { games: 0, won: 0, tied: 0, kills: 0, deaths: 0, assists: 0, betrayals: 0,
            suicides: 0, headshots: 0, bestSpree: 0, score: 0, medals: {}, weapons: {}, recent: [] };
        c.games++;
        c.won += p.won ? 1 : 0;
        c.tied += p.tied ? 1 : 0;
        for (const k of ['kills', 'deaths', 'assists', 'betrayals', 'suicides'])
            c[k] += p[k];
        c.score += Math.max(0, p.score);
        c.bestSpree = Math.max(c.bestSpree, p.spree);
        let medals = 0, headshots = 0;
        for (const [name, n] of Object.entries(p.medals)) {
            c.medals[name] = (c.medals[name] || 0) + n;
            medals += n;
        }
        for (const [d, [kills, deaths, heads]] of Object.entries(p.weapons)) {
            const w = c.weapons[d] || (c.weapons[d] = [0, 0, 0]);
            w[0] += kills;
            w[1] += deaths;
            w[2] += heads;
            headshots += heads;
        }
        c.headshots += headshots;
        c.recent.unshift({ at, map: game.map, playlist: game.playlist, ranked: game.ranked, teams: game.teams,
            won: p.won, tied: p.tied, place: p.standing + 1, score: p.score, kills: p.kills, deaths: p.deaths,
            assists: p.assists, medals });
        c.recent.length = Math.min(c.recent.length, RECENT_GAMES);
        careers.set(p.xuid, c);
    }
    saveCareers();
    log('game result:', JSON.stringify(game.map), JSON.stringify(game.playlist || 'custom game'), 'for',
        known.map((p) => JSON.stringify(accounts.get(p.xuid).gamertag)).join(', '));
    return null;
}

// ---------------------------------------------------------------------------------------------------------------
// title storage: the game's own HTTP/1.0 client (no Host header, needs an exact "Content-Length: n" header)

const TITLE_PREFIX = /^\/storage\/title\/tracked\/\d+\/[^/]+\/(.+)$/;
const storageCache = new Map(); // relative path -> Buffer | null
let hopperFilePatched = false;

// Locate a BLF chunk (and check _eof auth) using the exact header rules of network_blf_find_chunk_in_file.
function blfLocateChunk(buf, targetType, targetMajor) {
    if (!buf || buf.length < 77)
        return null;
    const be = buf.readUInt16BE(12) === 0xfffe;
    const le = !be && buf.readUInt16LE(12) === 0xfffe;
    if (!be && !le)
        return null;
    const tagAt = (at) => {
        const s = buf.subarray(at, at + 4).toString('latin1');
        return le ? [...s].reverse().join('') : s;
    };
    const i32 = (at) => (le ? buf.readInt32LE(at) : buf.readInt32BE(at));
    const i16 = (at) => (le ? buf.readInt16LE(at) : buf.readInt16BE(at));
    const blfSize = i32(4);
    if (tagAt(0) !== '_blf' || i16(8) !== 1 || blfSize < 48 || blfSize > buf.length)
        return null;
    let at = blfSize, found = null, eofAuth = -1;
    while (at + 12 <= buf.length) {
        const type = tagAt(at), size = i32(at + 4), major = i16(at + 8), minor = i16(at + 10);
        if (size < 12 || at + size > buf.length || major < 0 || minor < 0)
            return null;
        if (type === targetType && major === targetMajor)
            found = { payloadStart: at + 12, payloadEnd: at + size };
        if (type === '_eof') {
            if (size < 17)
                return null;
            eofAuth = buf[at + 16];
            break;
        }
        at += size;
    }
    return found && eofAuth !== -1 ? { le, ...found, eofAuth } : null;
}

// Widen ranked hoppers' maximum_skill_level_match_delta[0..49] in matchmaking_hopper_011.bin ('mhcf' v11 bitstream,
// exact layout of multiplayer_game_hopper_decode in tu/blamlibxbox/multiplayer_game_hopper.cpp). Only modifies the
// copy if the whole table parses and passes every validation check, so a corrupt or unknown file stays untouched.
function widenHopperSkillDelta(buf, targetDelta) {
    const loc = blfLocateChunk(buf, 'mhcf', 11);
    if (!loc || loc.eofAuth !== 0)
        return { data: buf, changed: false };
    const payload = buf.subarray(loc.payloadStart, loc.payloadEnd);
    const totalBits = payload.length * 8;
    let bitPos = 0, valid = true;
    const readBits = (n) => {
        if (!valid || n < 0 || n > 32 || bitPos + n > totalBits) { valid = false; return 0; }
        let v = 0;
        for (let i = 0; i < n; i++) {
            const b = bitPos + i;
            v = v * 2 + ((payload[b >> 3] >> (7 - (b & 7))) & 1);
        }
        bitPos += n;
        return v;
    };
    const skipBits = (n) => {
        if (!valid || n < 0 || bitPos + n > totalBits) { valid = false; return; }
        bitPos += n;
    };
    const skipString = (maxLen) => {
        for (let i = 0; i < maxLen; i++) {
            if (readBits(8) === 0)
                return;
        }
        valid = false;
    };
    const categoryCount = readBits(3);
    valid = valid && categoryCount >= 0 && categoryCount <= 4;
    for (let c = 0; valid && c < categoryCount; c++) {
        skipBits(16 + 6);
        skipString(32);
    }
    const hopperCount = readBits(6);
    valid = valid && hopperCount >= 0 && hopperCount <= 32;
    const patches = [];
    for (let h = 0; valid && h < hopperCount; h++) {
        skipString(32);
        skipBits(160 + 16 + 16);
        const hopperType = readBits(2);
        valid = valid && hopperType >= 0 && hopperType < 4;
        const isFfa = hopperType === 0 || hopperType === 1;
        const isRanked = hopperType === 1 || hopperType === 3;
        skipBits(6 + 5 + 16 + 64 + 64 + 32 + 17 + 17 + 17 + 17 + 4 + 4);
        const accessBit = readBits(4) - 1;
        const accountAccess = readBits(2);
        valid = valid && (accessBit === -1 || (accessBit >= 0 && accessBit < 8));
        valid = valid && accountAccess >= 0 && accountAccess < 3;
        skipBits(9);
        const rStats = readBits(2), rLang = readBits(2), rCountry = readBits(2);
        skipBits(1 + 4);
        valid = valid && rStats < 4 && rLang < 4 && rCountry < 4;
        const statsW = readBits(2), langF = readBits(2), countryF = readBits(2), gzF = readBits(2);
        valid = valid && statsW < 3 && langF < 3 && countryF < 3 && gzF < 3;
        const quitterPct = readBits(7);
        skipBits(4);
        valid = valid && quitterPct < 101;
        const rematchTimer = readBits(10), rematchGroup = readBits(2);
        valid = valid && rematchTimer < 1001 && rematchGroup < 3;
        skipBits(7 + 4 + 4 + 4 + 10 + 10 + 10);
        for (let i = 0; valid && i < 16; i++)
            valid = valid && readBits(7) < 101;
        skipBits(2 + 2 + 49 * 32);
        for (let d = 0; valid && d < 50; d++) {
            const atBit = bitPos;
            const cur = readBits(6);
            if (isRanked && cur < targetDelta)
                patches.push(atBit);
        }
        skipBits(32 + 32 + 32 + 1);
        for (let w = 0; valid && w < 16; w++)
            valid = valid && readBits(7) < 101;
        if (isFfa) {
            const minP = readBits(4) + 1, maxP = readBits(4) + 1;
            valid = valid && minP >= 2 && minP <= 16 && maxP >= 2 && maxP <= 16;
        } else if (isRanked) {
            const teams = readBits(3) + 1, minT = readBits(3) + 1, maxT = readBits(3) + 1;
            skipBits(3);
            const bigThresh = readBits(4) + 1, bigImbal = readBits(3);
            skipBits(1);
            valid = valid && teams >= 2 && teams <= 8 && minT >= 1 && minT <= 8 && maxT >= 1 && minT <= maxT &&
                teams * maxT <= 16 && bigThresh >= 1 && bigThresh <= 16 && bigImbal <= 6;
        } else {
            const teams = readBits(3) + 1, minT = readBits(3) + 1, maxT = readBits(3) + 1;
            skipBits(2);
            valid = valid && teams >= 2 && teams <= 8 && minT >= 1 && minT <= 8 && maxT >= 1 && minT <= maxT &&
                teams * maxT <= 16;
        }
    }
    if (!valid || !patches.length)
        return { data: buf, changed: false };
    const out = Buffer.from(buf);
    const outPayload = out.subarray(loc.payloadStart, loc.payloadEnd);
    for (const atBit of patches) {
        for (let i = 0; i < 6; i++) {
            const b = atBit + i, bit = (targetDelta >> (5 - i)) & 1;
            const mask = 1 << (7 - (b & 7));
            outPayload[b >> 3] = bit ? (outPayload[b >> 3] | mask) : (outPayload[b >> 3] & ~mask);
        }
    }
    return { data: out, changed: true };
}

// When matchmaking_hopper_011.bin is patched in memory, remove its entry from manifest_001.bin ('onfm' v1) so clients
// do not reject the widened file against the old salted SHA-1 hash; untracked files are still cached normally.
function stripManifestEntry(buf, suffix) {
    const loc = blfLocateChunk(buf, 'onfm', 1);
    if (!loc || loc.eofAuth !== 0)
        return buf;
    const payloadLen = loc.payloadEnd - loc.payloadStart;
    if (payloadLen < 4)
        return buf;
    const count = loc.le ? buf.readInt32LE(loc.payloadStart) : buf.readInt32BE(loc.payloadStart);
    if (count <= 0 || count > 512 || 4 + count * 100 > payloadLen)
        return buf;
    const lowerSuffix = suffix.toLowerCase();
    const kept = [];
    for (let i = 0; i < count; i++) {
        const start = loc.payloadStart + 4 + i * 100;
        const raw = buf.subarray(start, start + 80);
        const nul = raw.indexOf(0);
        const p = raw.subarray(0, nul >= 0 ? nul : 80).toString('latin1').toLowerCase();
        if (!p.endsWith(lowerSuffix))
            kept.push(buf.subarray(start, start + 100));
    }
    if (kept.length === count)
        return buf;
    const out = Buffer.from(buf);
    if (loc.le)
        out.writeInt32LE(kept.length, loc.payloadStart);
    else
        out.writeInt32BE(kept.length, loc.payloadStart);
    for (let i = 0; i < kept.length; i++)
        kept[i].copy(out, loc.payloadStart + 4 + i * 100);
    out.fill(0, loc.payloadStart + 4 + kept.length * 100, loc.payloadStart + 4 + count * 100);
    return out;
}

function storageFile(rel) {
    if (storageCache.has(rel))
        return storageCache.get(rel);
    let data = null;
    if (!rel.split('/').some((part) => part === '..' || part === '' || part.startsWith('.'))) {
        try {
            data = fs.readFileSync(path.join(STORAGE_DIR, 'default_hoppers', ...rel.split('/')));
        } catch { /* 404 */ }
    }
    if (data && RANKED_SKILL_MATCH_DELTA > 0) {
        const lowerRel = rel.toLowerCase();
        if (lowerRel === 'matchmaking_hopper_011.bin') {
            const patched = widenHopperSkillDelta(data, RANKED_SKILL_MATCH_DELTA);
            data = patched.data;
            hopperFilePatched = patched.changed;
            if (patched.changed)
                log('title storage: widened ranked skill match delta in', rel, 'to', RANKED_SKILL_MATCH_DELTA);
        } else if (lowerRel === 'manifest_001.bin') {
            storageFile('matchmaking_hopper_011.bin');
            if (hopperFilePatched)
                data = stripManifestEntry(data, 'matchmaking_hopper_011.bin');
        }
    }
    storageCache.set(rel, data);
    return data;
}

function storageReply(sock, status, body) {
    countOut(body.length + 80);
    const reason = { 200: 'OK', 404: 'Not Found', 400: 'Bad Request', 500: 'Internal Server Error' }[status] || 'Error';
    sock.end(Buffer.concat([
        Buffer.from(`HTTP/1.1 ${status} ${reason}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`),
        body,
    ]));
}

// The file in an upload and its type. The game sends it as the one file of a form (Content-Type multipart/form-data,
// the file's own type in its part's headers); a plain body is taken as it is.
function uploadPart(head, body) {
    const type = (/\r\ncontent-type:\s*([^\r]*)/i.exec(head) || [])[1] || '';
    const boundary = (/^multipart\/form-data;.*boundary="?([^";]+)"?/i.exec(type) || [])[1];
    if (!boundary)
        return { type, data: body };
    const open = body.indexOf('--' + boundary);
    const start = open < 0 ? -1 : body.indexOf('\r\n\r\n', open);
    if (start < 0)
        return { type: '', data: Buffer.alloc(0) };
    const partHead = body.subarray(open, start).toString('latin1');
    const close = body.indexOf('\r\n--' + boundary, start + 4);
    return {
        type: (/\r\ncontent-type:\s*([^\r]*)/i.exec(partHead) || [])[1] || '',
        data: body.subarray(start + 4, close < 0 ? body.length : close),
    };
}

// ---------------------------------------------------------------------------------------------------------------
// File Share, Bungie.net's part of the Service Record: each player's slots of maps, game types and screenshots, which
// anyone can look through and download in game. The game asks /gameapi/Files*.ashx on this storage server, in plain
// "Key: value" lines (tu/networkinglibxbox/online_files.cpp). It uploads each file already compressed (_blf, chdr, the
// content chunk raw or as a _cmp, _eof) and gets the same bytes back on download. It checks nothing in a download, so
// every upload is checked here before anyone else can have it. Films and clips are not taken: they would use up the
// server's monthly data. The share is the free one retail had: 6 slots, 25 MB.
const FILESHARE_FILE = path.join(DATA_DIR, 'fileshare.json');
const FILESHARE_DIR = path.join(DATA_DIR, 'fileshare');
const SHARE_SLOTS = 6;
const SHARE_QUOTA_BYTES = 25 * 1024 * 1024; // of the files' uncompressed sizes, as the game counts it
const SHARE_PARTIAL_MS = 3 * 24 * 3600 * 1000; // an upload that never came frees its slot
const SHARE_TYPE_NAMES = ['', 'GameVariantCtf', 'GameVariantSlayer', 'GameVariantOddball', 'GameVariantKing',
    'GameVariantJuggernaut', 'GameVariantTerritories', 'GameVariantAssault', 'GameVariantInfection', 'GameVariantVip',
    'MapVariant', 'Film', 'FilmClip', 'Screenshot'];
const fourcc = (s) => s.split('').reduce((v, c) => v * 256 + c.charCodeAt(0), 0); // the game's 'abcd' constants
const BLF = { blf: fourcc('_blf'), eof: fourcc('_eof'), cmp: fourcc('_cmp'), chdr: fourcc('chdr'), athr: fourcc('athr'),
    mpvr: fourcc('mpvr'), mapv: fourcc('mapv'), scnd: fourcc('scnd') };
// what each file type may hold: its content chunk, and the largest that chunk and the uploaded file may be. A screenshot
// is shown before download through a buffer of 0x4D800 bytes (simulation_view.cpp), so it can be no bigger.
const shareKind = (type) => type >= 1 && type <= 9 ? { chunk: BLF.mpvr, chunkMax: 0x1000, fileMax: 0x2000 }
    : type === 10 ? { chunk: BLF.mapv, chunkMax: 0x20000, fileMax: 0x20000 }
    : type === 13 ? { chunk: BLF.scnd, chunkMax: 0x4D800, fileMax: 0x4D800 } : null;

const shares = new Map(); // owner xuid -> Map: slot -> { serverId, state 'Partial' | 'Ready', fileType, size, fullSize, ... }
try {
    for (const [xuid, slots] of Object.entries(JSON.parse(fs.readFileSync(FILESHARE_FILE, 'utf8'))))
        shares.set(xuid, new Map(Object.entries(slots).map(([slot, rec]) => [+slot, rec])));
} catch (e) {
    if (e.code !== 'ENOENT')
        throw e;
}
let sharesTimer = null;
function saveShares() {
    if (sharesTimer)
        return;
    sharesTimer = setTimeout(() => {
        sharesTimer = null;
        const tmp = FILESHARE_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries([...shares].filter(([, slots]) => slots.size)
            .map(([xuid, slots]) => [xuid, Object.fromEntries(slots)]))), { mode: 0o600 });
        fs.renameSync(tmp, FILESHARE_FILE);
    }, 1000);
}
const shareFilePath = (owner, serverId) => path.join(FILESHARE_DIR, owner, serverId + '.blf');

// a player's slots, with uploads that never came dropped
function shareOf(owner) {
    const slots = shares.get(owner) || new Map();
    for (const [slot, rec] of slots)
        if (rec.state === 'Partial' && now() - rec.created > SHARE_PARTIAL_MS) {
            slots.delete(slot);
            saveShares();
        }
    return slots;
}

function deleteShareSlot(owner, slot) {
    const rec = shareOf(owner).get(slot);
    if (!rec)
        return;
    shares.get(owner).delete(slot);
    saveShares();
    fs.rm(shareFilePath(owner, rec.serverId), { force: true }, () => {});
}

// The metadata in a file's chdr chunk (s_saved_game_item_metadata_packed at +0x10), or a reason it is not one the game
// itself would load (saved_game_metadata_is_valid: nothing after a string's end, padding zero, no survival).
function shareMetadata(c) {
    const m = c.subarray(0x10);
    const zeroAfterEnd = (from, bytes, width) => {
        let end = from;
        while (end < from + bytes && (width === 2 ? m.readUInt16LE(end) : m[end]))
            end += width;
        return end < from + bytes && m.subarray(end, from + bytes).every((b) => b === 0) ? end : -1;
    };
    const nameEnd = zeroAfterEnd(0x08, 0x20, 2), descEnd = zeroAfterEnd(0x28, 0x80, 1),
        authorEnd = zeroAfterEnd(0xa8, 0x10, 1);
    if (nameEnd < 0 || descEnd < 0 || authorEnd < 0)
        return 'a name, description or author runs over';
    if (m[0xbd] || m[0xbe] || m[0xbf] || m.readInt16LE(0xee) !== 0)
        return 'bad metadata padding';
    const line = (s) => s.replace(/[\x00-\x1f\x7f]/g, ' '); // one line each in the catalogue
    return {
        uniqueId: m.readBigUInt64LE(0).toString(16).toUpperCase().padStart(16, '0'),
        name: line(m.subarray(0x08, nameEnd).toString('utf16le')),
        description: line(m.subarray(0x28, descEnd).toString('utf8')),
        author: line(m.subarray(0xa8, authorEnd).toString('latin1')),
        fileType: m.readInt32LE(0xb8),
        authorOnline: m[0xbc] ? 1 : 0,
        authorXuid: m.readBigInt64LE(0xc0).toString(),
        sizeBytes: Number(m.readBigUInt64LE(0xc8)),
        date: m.readBigInt64LE(0xd0).toString(),
        lengthSeconds: m.readInt32LE(0xd8),
        campaignId: m.readInt32LE(0xdc),
        mapId: m.readInt32LE(0xe0),
        gameEngineType: m.readInt32LE(0xe4),
        campaignDifficulty: m.readInt32LE(0xe8),
        gameId: m.readBigInt64LE(0xf0).toString(),
    };
}

// Check an uploaded file the way the game will read it, and return its metadata or why it was turned down: one _blf
// in this machine's byte order first, one valid chdr of the file type said, one content chunk of that type (raw, or a
// _cmp that inflates to exactly it), maybe an athr, and last a plain (unauthenticated) _eof.
// The game's upload file is written through a buffered writer that flushes whole 4 KB blocks, so the BLF is followed
// by zeros up to a 4 KB boundary (seen: 9445 bytes of file in a 12288-byte upload). Cut the file at its _eof when
// everything after it is zero; anything else is left for checkShareFile to turn down.
function shareTrimPadding(data) {
    let pos = 0;
    while (pos + 12 <= data.length) {
        const type = data.readUInt32LE(pos), size = data.readUInt32LE(pos + 4);
        if (size < 12 || pos + size > data.length)
            return data;
        pos += size;
        if (type === BLF.eof)
            return data.subarray(pos).every((b) => b === 0) ? data.subarray(0, pos) : data;
    }
    return data;
}

function checkShareFile(data, fileType, fullSize) {
    const kind = shareKind(fileType);
    let meta = null, content = 0, pos = 0, ended = false;
    while (pos < data.length) {
        if (pos + 12 > data.length)
            return 'a chunk runs past the end';
        const type = data.readUInt32LE(pos), size = data.readUInt32LE(pos + 4), major = data.readInt16LE(pos + 8);
        if (size < 12 || pos + size > data.length)
            return 'a chunk runs past the end';
        const c = data.subarray(pos, pos + size);
        if (pos === 0) {
            if (type !== BLF.blf || size !== 0x30 || major !== 1 || c.readInt16LE(12) !== -2)
                return 'not a little-endian BLF file';
        } else if (type === BLF.blf) {
            return 'two _blf chunks';
        } else if (type === BLF.eof) {
            // total_file_size is not checked: the game writes the length before the footer when it copies a file
            // (saved_game_files) but leaves it 0 in the files it saves itself, and only checks it for CRC or signed
            // files. Uploads must carry no authentication (type 0, the 17-byte footer).
            if (size !== 17 || pos + size !== data.length || c[16] !== 0)
                return 'a bad _eof';
        } else if (type === BLF.chdr) {
            if (meta || major !== 9 || size !== 0x108)
                return 'a bad chdr';
            meta = shareMetadata(c);
            if (typeof meta === 'string')
                return meta;
        } else if (type === BLF.athr) {
            // who built the file: kept as it is
        } else {
            let inner = c;
            if (type === BLF.cmp) {
                const want = size >= 17 ? c.readUInt32LE(13) : 0;
                if (size < 17 || c[12] !== 0 || want < 12 || want > kind.chunkMax)
                    return 'a bad _cmp';
                try {
                    inner = zlib.inflateSync(c.subarray(17), { maxOutputLength: want });
                } catch {
                    return 'a _cmp that does not inflate';
                }
                if (inner.length !== want || inner.readUInt32LE(4) !== want)
                    return 'a _cmp of the wrong size';
            }
            if (content++ || inner.readUInt32LE(0) !== kind.chunk || inner.length > kind.chunkMax)
                return 'not the content its file type says';
        }
        pos += size;
        ended = type === BLF.eof;
    }
    if (!ended)
        return 'no _eof at the end';
    if (!meta || !content)
        return 'no chdr or no content';
    if (meta.fileType !== fileType || meta.sizeBytes !== fullSize)
        return 'its chdr does not match the upload';
    return meta;
}

// the catalogue of one player's share, as the game parses it (online_files.cpp, in this order, CRLF lines)
function shareCatalogue(owner) {
    const slots = shareOf(owner);
    const lines = [`QuotaBytes: ${SHARE_QUOTA_BYTES}`, `QuotaSlots: ${SHARE_SLOTS}`, `SlotCount: ${SHARE_SLOTS}`,
        `VisibleSlots: ${SHARE_SLOTS}`, 'SubscriptionHash: 0', 'Message: '];
    for (let slot = 0; slot < SHARE_SLOTS; slot++) {
        const rec = slots.get(slot);
        lines.push(`StartSlot: ${slot}`, `  Guid: ${rec ? rec.serverId : ''}`, `  State: ${rec ? rec.state : 'Empty'}`);
        if (rec && rec.state === 'Partial')
            lines.push(`  SizeBytes: ${rec.fullSize}`);
        else if (rec) {
            const m = rec.meta;
            lines.push(`  Name: ${m.name}`, `  Description: ${m.description}`, `  Author: ${m.author}`,
                `  AuthorXuid: ${m.authorXuid}`, `  AuthorXuidIsOnline: ${m.authorOnline}`, `  SizeBytes: ${m.sizeBytes}`,
                `  FileType: ${SHARE_TYPE_NAMES[rec.fileType]}`, `  SecondsPast19700101: ${m.date}`,
                `  LengthSeconds: ${m.lengthSeconds}`, `  CampaignID: ${m.campaignId}`, `  MapID: ${m.mapId}`,
                `  GameEngineType: ${m.gameEngineType}`, `  CampaignDifficulty: ${m.campaignDifficulty}`,
                `  GameID: ${m.gameId}`);
        }
        lines.push('EndSlot');
    }
    return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}

// One /gameapi request: [status, body]. 400 tells the game to give the transfer up for good, 500 to try it later.
// Every caller must be a player with an account who is online from the address the request comes from; only a share's
// owner may change it.
function routeGameApi(name, query, headers, body, head, ip) {
    const xuidOf = (s) => /^[0-9a-f]{16}$/i.test(s || '') ? s.toUpperCase() : null;
    const arg = (key) => query.get(key) !== null ? query.get(key) : headers[key.toLowerCase()];
    const user = xuidOf(arg('userId')), owner = xuidOf(arg('shareId'));
    const slot = Number.parseInt(arg('slot'), 10), serverId = String(arg('serverId') || '').toUpperCase();
    const text = (s) => [200, Buffer.from(s)];
    const fail = (status, why) => {
        if (why)
            log('file share:', name, why, 'from', user ? (accounts.get(user) || {}).gamertag || user : '?');
        return [status, Buffer.alloc(0)];
    };
    if (!user || !accounts.has(user) || guestNumber(user) !== 0 || !online(user) || players.get(user).ip !== ip)
        return fail(404);
    const own = owner === user;
    const rec = owner && Number.isInteger(slot) ? shareOf(owner).get(slot) : null;
    const found = rec && rec.serverId === serverId;
    switch (name.toLowerCase()) {
    case 'filesgetcatalog':
        return owner ? [200, shareCatalogue(owner)] : fail(400);
    case 'filesnewupload': {
        const fileType = +query.get('fileType'), size = +query.get('compressedSize'),
            fullSize = +query.get('uncompressedSize'), kind = shareKind(fileType);
        if (!own || !(slot >= 0 && slot < SHARE_SLOTS))
            return fail(400, 'not their own share');
        if (!kind)
            return fail(400, 'file type ' + fileType + ' not taken');
        if (!(size > 0 && size <= kind.fileMax && fullSize > 0))
            return fail(400, 'a file of ' + size + ' bytes');
        if (rec && rec.state === 'Ready')
            return fail(400, 'slot ' + slot + ' is taken');
        const others = [...shareOf(owner)].filter(([s]) => s !== slot).map(([, r]) => r);
        if (others.reduce((t, r) => t + r.fullSize, 0) + fullSize > SHARE_QUOTA_BYTES)
            return fail(400, 'share full');
        const id = crypto.randomBytes(8).toString('hex').toUpperCase();
        if (!shares.has(owner))
            shares.set(owner, new Map());
        if (rec)
            deleteShareSlot(owner, slot);
        shares.get(owner).set(slot, { serverId: id, state: 'Partial', fileType, size, fullSize, created: now() });
        saveShares();
        return text(id); // the id alone: the game takes the whole body as it
    }
    case 'filesgetuploadprogress':
        // always from the start: the game's resume of an upload reads past the end of its file for anything else
        return own && found && rec.state === 'Partial' ? text('0') : fail(400);
    case 'filesupload': {
        if (!own || !found || rec.state !== 'Partial')
            return fail(400, 'no upload waiting for ' + serverId);
        const part = uploadPart(head, body);
        const data = part.data.length === rec.size ? shareTrimPadding(part.data) : null;
        const meta = data ? checkShareFile(data, rec.fileType, rec.fullSize) : 'not the size it said';
        if (typeof meta === 'string') {
            deleteShareSlot(owner, slot);
            return fail(400, 'upload turned down: ' + meta);
        }
        const file = shareFilePath(owner, rec.serverId);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file + '.tmp', data, { mode: 0o600 });
        fs.renameSync(file + '.tmp', file);
        Object.assign(rec, { state: 'Ready', size: data.length, meta, uploaded: now() });
        saveShares();
        log('file share:', JSON.stringify(accounts.get(user).gamertag), 'shared', SHARE_TYPE_NAMES[rec.fileType],
            JSON.stringify(meta.name), 'in slot', slot);
        return text('ok');
    }
    case 'filesstagefordownload':
        if (!found || rec.state !== 'Ready')
            return fail(400);
        // the screenshot viewer fetches this with nothing else sent, so it names everything
        return text(`Size: ${rec.size}\r\nFullSize: ${rec.fullSize}\r\nInitialUrl: /gameapi/FilesDownload.ashx?` +
            `userId=${user}&shareId=${owner}&slot=${slot}&serverId=${rec.serverId}\r\n`);
    case 'filesdownload':
    case 'filesresumedownload': {
        if (!found || rec.state !== 'Ready')
            return fail(400);
        if (MONTHLY_BYTES && usage.month === month() && usage.bytes >= MONTHLY_BYTES)
            return fail(500); // the month's data is used up: the game tries again later
        const start = Number.parseInt(headers.startposition || '0', 10);
        let data;
        try {
            data = fs.readFileSync(shareFilePath(owner, rec.serverId));
        } catch {
            return fail(500, 'file missing: ' + rec.serverId);
        }
        return start >= 0 && start < data.length ? [200, data.subarray(start)] : fail(400);
    }
    case 'filesdelete':
        if (own && found)
            deleteShareSlot(owner, slot);
        return text('ok');
    default:
        return fail(404);
    }
}

// the extra lines the game sends with a transfer, name: "value" (http_stream.cpp)
function requestHeaders(head) {
    const out = {};
    for (const line of head.split('\r\n').slice(1)) {
        const m = /^([^:]+):\s*"?(.*?)"?\s*$/.exec(line);
        if (m)
            out[m[1].trim().toLowerCase()] = m[2];
    }
    return out;
}

const storage = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.setTimeout(15000, () => sock.destroy());
    sock.on('error', () => {});
    sock.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        if (buf.length > 1 << 20)
            return sock.destroy();
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0)
            return;
        const head = buf.subarray(0, end).toString('latin1');
        const [method, target] = head.split('\r\n')[0].split(' ');
        const length = +((/\r\ncontent-length:\s*(\d+)/i.exec(head) || [])[1] || 0);
        if (buf.length < end + 4 + length)
            return; // wait for the whole POST body
        sock.removeAllListeners('data');
        const p = (target || '').split('?')[0];
        const api = /^\/gameapi\/(\w+)\.ashx$/i.exec(p);
        if (api) {
            let status = 500, reply = Buffer.alloc(0);
            try {
                [status, reply] = routeGameApi(api[1], new URLSearchParams(target.split('?')[1] || ''),
                    requestHeaders(head), buf.subarray(end + 4, end + 4 + length), head, plainIp(sock.remoteAddress));
            } catch (e) {
                log('file share:', api[1], 'failed:', e.message);
            }
            storageReply(sock, status, reply);
        } else if (method === 'GET') {
            const m = TITLE_PREFIX.exec(p);
            const data = m ? storageFile(m[1]) : null;
            storageReply(sock, data ? 200 : 404, data || Buffer.alloc(0));
        } else if (method === 'POST' && /^\/upload_server\/stats\.ashx$/i.test(p)) {
            // the game sends its campaign results and matchmaking quality here too: only a multiplayer game is kept.
            // Always DONE: the game would only send it again.
            const part = uploadPart(head, buf.subarray(end + 4, end + 4 + length));
            if (/x-halo3-multi/i.test(part.type)) {
                const why = routeGameResult(part.data, plainIp(sock.remoteAddress));
                if (why)
                    log('game result not kept:', why);
            }
            storageReply(sock, 200, Buffer.from('DONE'));
        } else {
            storageReply(sock, 404, Buffer.alloc(0));
        }
        if (VERBOSE)
            log('storage', method, p);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// housekeeping: consoles that stopped heartbeating take their sessions with them

setInterval(() => {
    const t = now();
    for (const [sid, s] of sessions)
        if (!online(s.hostXuid) && t - s.created > PLAYER_TIMEOUT_MS)
            deleteSession(sid, 'host offline');
    for (const [xuid, p] of players)
        if (t - p.lastSeen > PLAYER_TIMEOUT_MS * 5)
            players.delete(xuid);
    for (const [sid, m] of matches)
        if (t - m.touched > MATCH_KEEP_MS) {
            matches.delete(sid);
            saveStats();
        }
    for (const [mac, r] of relayByMac)
        if (r.expires <= t)
            relayByMac.delete(mac);
    for (const [ip, list] of creations)
        if (!list.some((x) => t - x < 3600000))
            creations.delete(ip);
    for (const [xuid, list] of requestTimes)
        if (!list.some((x) => t - x < 3600000))
            requestTimes.delete(xuid);
    for (const [xuid, list] of invitesTo) {
        const waiting = list.filter((i) => i.expires > t);
        if (waiting.length)
            invitesTo.set(xuid, waiting);
        else
            invitesTo.delete(xuid);
    }
}, 10000).unref();

api.listen(API_PORT, API_HOST, () => log(`api on ${TLS_CERT ? 'https' : 'http'}://${API_HOST}:${API_PORT}`));
relay.bind(RELAY_PORT, () => log(`relay on udp ${RELAY_PORT}`));
storage.listen(STORAGE_PORT, () => log(`title storage on tcp ${STORAGE_PORT} from ${STORAGE_DIR}`));
for (const s of [api, storage])
    s.on('error', (e) => { log('fatal', e.message); process.exit(1); });
relay.on('error', (e) => { log('fatal', e.message); process.exit(1); });
