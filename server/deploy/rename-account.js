#!/usr/bin/env node
// Give an account a new gamertag and lock it: the player keeps the account (stats, friends) but can't change the
// name back from the game. Run it while the server is stopped, because the server writes accounts.json itself.
//
// usage: sudo systemctl stop halo3-server
//        sudo -u halo3 node rename-account.js /opt/halo3-server/data "<old gamertag>" "<new gamertag>"
//        sudo systemctl start halo3-server
'use strict';
const fs = require('fs');
const path = require('path');

const [dataDir, oldName, newName] = process.argv.slice(2);
if (!dataDir || !oldName || !newName) {
    console.error('usage: node rename-account.js <data dir> "<old gamertag>" "<new gamertag>"');
    process.exit(2);
}
if (!/^[A-Za-z0-9][A-Za-z0-9 ]{0,14}$/.test(newName)) {
    console.error('The new gamertag must be 1-15 letters, digits or spaces, starting with a letter or digit.');
    process.exit(2);
}
const file = path.join(dataDir, 'accounts.json');
const accounts = JSON.parse(fs.readFileSync(file, 'utf8'));
const target = accounts.find((a) => a.gamertag.toLowerCase() === oldName.toLowerCase());
if (!target) {
    console.error(`No account called "${oldName}".`);
    process.exit(1);
}
if (accounts.some((a) => a !== target && a.gamertag.toLowerCase() === newName.toLowerCase())) {
    console.error(`"${newName}" is already taken.`);
    process.exit(1);
}
target.gamertag = newName;
target.nameLocked = true;
fs.copyFileSync(file, `${file}.before-rename-${Date.now()}`);
const tmp = `${file}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(accounts, null, 1), { mode: 0o600 });
fs.renameSync(tmp, file);
console.log(`${target.xuid}: now "${newName}", locked.`);
