// port/sdk/online (host code, both hosts): the gamertags of known matchmaking bots, so the game can mark them "[bot]"
// and leave them out of host selection and the Bot Backfill setting even when one plays alone from its own address.
//
// The Live server does not say which players are bots. This list starts with the bot names seen so far, learns every
// gamertag that arrives from a bot server (3+ consoles behind one public address on consecutive game ports: one machine
// running many game instances; see network_session.cpp), and is saved as known_bots.txt in the port's data directory
// (one gamertag a line, '#' comments) where a player can add or remove names. Gamertags are unique on a Live server, so
// a name identifies an account. Names compare ignoring ASCII case.
//
// Called from the game's thread and the UI; a spin lock keeps the table consistent.
#include "../runtime/port_abi.h"
#include "../kernel/storage.h"

#define BOT_NAME_CHARS 16 // the game's gamertag buffers: 15 characters and a terminator
#define BOT_LIMIT 512
#define BOT_FILE "known_bots.txt"
#define BOT_FILE_LIMIT (BOT_LIMIT * 20 + 1024)

typedef unsigned short u16;

static const char *const k_seed[] = {
    "NeighborH3", "Lunchbox07", "Karma2007", "GandhiHop", "AceMLG08", "Pistola08",
    "LegitMLG", "Victory X", "Clutch07", "ScottyGee", "ElamiteH3", "SovietMLG", "Ghostayame",
};

static const u16 k_suffix[] = { '[', 'b', 'o', 't', ']' };
#define SUFFIX_LENGTH 5

static struct {
    int lock, loaded;
    int generation; // bumped each time a name is learned, so the game can re-mark players already in a match
    int count;
    char names[BOT_LIMIT][BOT_NAME_CHARS];
} g_bots;

static void lock(void)
{
    while (__atomic_exchange_n(&g_bots.lock, 1, __ATOMIC_ACQUIRE) != 0) {
    }
}

static void unlock(void) { __atomic_store_n(&g_bots.lock, 0, __ATOMIC_RELEASE); }

static char lower(char c) { return c >= 'A' && c <= 'Z' ? (char)(c - 'A' + 'a') : c; }

static int same_name(const char *a, const char *b)
{
    for (int i = 0; i < BOT_NAME_CHARS; i++) {
        if (lower(a[i]) != lower(b[i]))
            return 0;
        if (a[i] == 0)
            return 1;
    }
    return 1;
}

static int find(const char *name)
{
    for (int i = 0; i < g_bots.count; i++)
        if (same_name(g_bots.names[i], name))
            return i;
    return -1;
}

// Adds a name (already ASCII); 1 when it was new.
static int add(const char *name)
{
    if (name[0] == 0 || g_bots.count >= BOT_LIMIT || find(name) >= 0)
        return 0;
    int n = 0;
    while (n < BOT_NAME_CHARS - 1 && name[n] != 0) {
        g_bots.names[g_bots.count][n] = name[n];
        n++;
    }
    g_bots.names[g_bots.count][n] = 0;
    g_bots.count++;
    return 1;
}

// A game gamertag (UTF-16, without any "[bot]" this file added) as ASCII; 0 when it is empty or not plain ASCII.
static int to_ascii(const u16 *gamertag, char out[BOT_NAME_CHARS])
{
    int n = 0;
    while (n < BOT_NAME_CHARS - 1 && gamertag[n] != 0) {
        if (gamertag[n] < 32 || gamertag[n] > 126)
            return 0;
        out[n] = (char)gamertag[n];
        n++;
    }
    out[n] = 0;
    // a name already marked here: compare without the mark
    if (n > SUFFIX_LENGTH) {
        int marked = 1;
        for (int i = 0; i < SUFFIX_LENGTH; i++)
            if ((u16)out[n - SUFFIX_LENGTH + i] != k_suffix[i])
                marked = 0;
        if (marked)
            out[n - SUFFIX_LENGTH] = 0;
    }
    return out[0] != 0;
}

static void save(void)
{
    static char text[BOT_FILE_LIMIT];
    unsigned int n = 0;
    static const char header[] =
        "# Matchmaking bots: one gamertag a line. The game shows these players as \"name[bot]\", never picks them to\n"
        "# host over a human, and Bot Backfill treats them as bots. It adds names it sees arriving from a bot server;\n"
        "# add or remove names by hand (with the game closed).\n";
    for (unsigned int i = 0; header[i] != 0 && n < sizeof(text) - 1; i++)
        text[n++] = header[i];
    for (int i = 0; i < g_bots.count; i++) {
        for (int c = 0; g_bots.names[i][c] != 0 && n < sizeof(text) - 2; c++)
            text[n++] = g_bots.names[i][c];
        if (n < sizeof(text) - 1)
            text[n++] = '\n';
    }
    port_storage_data_write(BOT_FILE, text, n);
}

static void load(void)
{
    if (g_bots.loaded)
        return;
    g_bots.loaded = 1;
    static char text[BOT_FILE_LIMIT];
    unsigned int size = 0;
    int have_file = port_storage_data_read(BOT_FILE, text, sizeof(text) - 1, &size) == 0;
    if (have_file) {
        text[size] = 0;
        const char *p = text;
        while (*p != 0) {
            const char *end = p;
            while (*end != 0 && *end != '\n')
                end++;
            const char *a = p, *b = end;
            while (a < b && (*a == ' ' || *a == '\t'))
                a++;
            while (b > a && (b[-1] == ' ' || b[-1] == '\t' || b[-1] == '\r'))
                b--;
            if (a < b && *a != '#' && b - a < BOT_NAME_CHARS) {
                char name[BOT_NAME_CHARS];
                int n = 0;
                while (a < b)
                    name[n++] = *a++;
                name[n] = 0;
                add(name);
            }
            p = *end != 0 ? end + 1 : end;
        }
    } else {
        for (unsigned int i = 0; i < sizeof(k_seed) / sizeof(k_seed[0]); i++)
            add(k_seed[i]);
        save();
    }
}

PORT_MS_ABI int port_bot_is_known(const u16 *gamertag)
{
    char name[BOT_NAME_CHARS];
    if (gamertag == 0 || !to_ascii(gamertag, name))
        return 0;
    lock();
    load();
    int known = find(name) >= 0;
    unlock();
    return known;
}

// 1 when the name was new (and the file was rewritten).
PORT_MS_ABI int port_bot_learn(const u16 *gamertag)
{
    char name[BOT_NAME_CHARS];
    if (gamertag == 0 || !to_ascii(gamertag, name))
        return 0;
    lock();
    load();
    int added = add(name);
    if (added) {
        save();
        __atomic_add_fetch(&g_bots.generation, 1, __ATOMIC_RELEASE);
    }
    unlock();
    return added;
}

PORT_MS_ABI int port_bot_generation(void) { return __atomic_load_n(&g_bots.generation, __ATOMIC_ACQUIRE); }

// Appends "[bot]" to a 16-character name buffer (cutting the name to fit) unless it already ends with it.
PORT_MS_ABI void port_bot_mark_name(u16 *name)
{
    int n = 0;
    while (n < BOT_NAME_CHARS - 1 && name[n] != 0)
        n++;
    if (n >= SUFFIX_LENGTH) {
        int marked = 1;
        for (int i = 0; i < SUFFIX_LENGTH; i++)
            if (name[n - SUFFIX_LENGTH + i] != k_suffix[i])
                marked = 0;
        if (marked)
            return;
    }
    if (n > BOT_NAME_CHARS - 1 - SUFFIX_LENGTH)
        n = BOT_NAME_CHARS - 1 - SUFFIX_LENGTH;
    for (int i = 0; i < SUFFIX_LENGTH; i++)
        name[n + i] = k_suffix[i];
    name[n + SUFFIX_LENGTH] = 0;
}
