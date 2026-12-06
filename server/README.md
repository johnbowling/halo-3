# Halo 3 online server

A self-hosted replacement for the Live service the PC port talks to: accounts, friends and game invites, matchmaking
sessions, the UDP relay that lets players behind home routers connect, and the title storage that holds the
matchmaking playlists.
One file (`server.js`), no dependencies beyond Node.js 18+.

| Listener | Port | Purpose |
|---|---|---|
| API (HTTP, behind HTTPS) | 8080 local, 443 public via Caddy | `/xlive/v1/...` accounts, friends, invites, sessions, search, statistics |
| Relay | UDP 3075 | public-address discovery, hole-punch introductions, relayed game traffic |
| Title storage | TCP 8000 | playlists (`title_storage/default_hoppers/...`), served to the game's own HTTP/1.0 client |

The game uses the relay only when the server URL is `https://`, so the API must be behind HTTPS on the same IPv4
address as the relay.

## Running it

```sh
node server.js                       # API on 127.0.0.1:8080, relay on 3075, storage on 8000
LOG=1 PUBLIC_IP=203.0.113.7 node server.js
```

Environment: `API_PORT`, `API_HOST`, `RELAY_PORT`, `STORAGE_PORT`, `PUBLIC_IP` (address handed to the game for title
storage), `DATA_DIR` (accounts, friends, statistics, ticket key), `STORAGE_DIR` (default `./title_storage`), `TLS_CERT`/`TLS_KEY` (serve
HTTPS directly, for testing), `LOG=1`.

`GET /status` shows players online, sessions and relay registrations.

## Deploying (Ubuntu 24.04, e.g. Oracle Cloud Always Free)

1. Open the ports in the cloud firewall (Oracle: the subnet's security list): TCP 80, 443, 8000 and UDP 3075.
2. Copy this folder, with `title_storage/` filled in, to the machine and run `sudo sh deploy/setup.sh [domain]`.
   Without a domain it uses `<ip-with-dashes>.sslip.io`. Caddy fetches the HTTPS certificate itself.
3. Players set **Live server** to the `https://` address it prints (`halo3.ini` `[network] live_server = ...`, or
   `--live <url>`).

## Statistics (EXP and rank)

The game writes each player's numbers during a Matchmaking match (a game played and the quit penalty at the start;
a game completed and the EXP for winning at the end) and reads them back to show EXP and rank. They are kept in
`DATA_DIR/stats.json`, one entry per account: back it up with `accounts.json`. Guests and the host's bots keep nothing.
Skill (the 1-50 number) is not worked out yet: Live did that itself, so everyone stays at 1.

## Careers (kills, medals, weapons, recent games)

At the end of a game its host uploads the whole carnage report to `/upload_server/stats.ashx` on the title storage
port, as it once did to Bungie.net. The server reads each player's kills, deaths, assists, medals and kills per weapon
from it and adds them to their career, kept in `DATA_DIR/careers.json` with the last 10 games: back it up with
`accounts.json`. A report counts once, only for players with an account here, only when it comes from the address a
player in it signed in from, and only when the server saw those players in a session together. The website's service
record shows it (`career` in `/web/v1/players/<gamertag>`).

## Friends and game invites

Players add each other from the Guide's Friends page (by gamertag) or from a player's menu in a lobby; the other
player accepts or declines from their own Friends page. A friendship always goes both ways. Friends and the requests
still waiting are kept in `DATA_DIR/friends.json`: back it up with `accounts.json`. A player has at most 100 friends
and 20 requests waiting for an answer, and sends at most 20 requests an hour.

A game invite goes to friends only, waits ten minutes at most and is not kept across a restart of the server. The
game asks for what waits (invites, friend requests) every 5 seconds while signed in (`GET /xlive/v1/invites/poll`).

The routes, with the bodies they take and return, are listed in `port/sdk/online/live.c`. A refusal is never a 404:
the game takes a 404 on these routes to mean the server has none of them.

## Title storage

`title_storage/default_hoppers/` mirrors the game's `/storage/title/tracked/11855/default_hoppers/` tree: the
manifest, network configuration, map signature list, playlist list and descriptions, and one folder per playlist
with its game set, game variants and map variants. Files are Bungie BLF files; the game checks variant hashes against
the game set and playlist files, not signatures. It is not kept in git.

## Testing

`node test/smoke.js` runs two simulated consoles against a temporary server.
