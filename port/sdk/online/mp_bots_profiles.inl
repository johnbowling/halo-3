// Bot profiles: each bot is a player of its own, with its own statistics and rank.
// (Part of mp_bots.cpp, which includes this file. It is not compiled on its own.)
//
// A bot's name, service tag, armour and natural skill come from its persona (k_bot_personas). Its xuid comes from the
// persona too, the same in every match on every host, so the Live server keeps that bot's numbers (EXP, highest skill,
// games played and won, skill in each playlist) under it as it keeps a player's (server/server.js takes a bot's
// numbers only from the match's host). The host asks for them in the background (bot_profiles.c) and puts them in
// the bot's player configuration, where a player's own game puts the player's: the lobby, the carnage report and
// matchmaking's team balance then see the bot's rank, not the host's.
//
// A bot with no numbers yet (it has never played, or the server has not answered yet, or the game is offline) starts
// where a new player starts: no EXP, skill 1. It earns its rank and skill as anyone does: the game works a player's
// skill in a playlist out of the games they have won there (multiplayer_game_hopper_compute_skill_level; the TrueSkill
// numbers Live kept are not kept, so every player's are the same), and the rank out of EXP and that skill.

} // namespace: the game's own globals are named outside it

#include "bot_profiles.h"
#include "networking/logic/network_leaderboard_globals_types.h"

extern unsigned long k_online_leaderboard_id_map[]; // online_statistics_xenon.cpp: the game's leaderboards' Live views

namespace {

// A bot profile's xuid: 0009B070000080xx, xx the persona's number from 01. Bit 15 keeps it apart from the xuids bots
// had before profiles (the lobby slot and persona in the low 14 bits), which the server ignores.
static const unsigned __int64 k_bot_profile_xuid_flag = 0x8000ULL;

static unsigned __int64 bot_profile_xuid(int persona_index)
{
    return k_bot_xuid_base | k_bot_profile_xuid_flag | (unsigned __int64)((persona_index + 1) & 0xFF);
}

static int bot_profile_persona_of(unsigned __int64 xuid)
{
    if ((xuid & ~0xFFULL) != (k_bot_xuid_base | k_bot_profile_xuid_flag))
        return -1;
    const int index = (int)(xuid & 0xFF) - 1;
    return index >= 0 && index < k_bot_persona_count ? index : -1;
}

// The playlist this machine's matchmaking lobby is in (0xFFFF: none) and the Live view its skill is kept in (0: none):
// what a player's own game asks the server for (network_leaderboard_submit_query_for_user).
static unsigned int bot_profile_playlist_view(unsigned short *playlist)
{
    *playlist = network_leaderboard_globals.playlist;
    const long board = (long)network_leaderboard_globals.playlist_skill_leaderboard;
    if (*playlist == 0xFFFF || board < 0)
        return 0;
    return (unsigned int)k_online_leaderboard_id_map[board];
}

static long bot_profile_pin(long value, long lowest, long highest)
{
    return value < lowest ? lowest : value > highest ? highest : value;
}

// Puts the bot's own numbers (none yet: a new player's) into its player configuration, in place of whatever was there
// (a new bot's configuration starts as a copy of the host's).
static void bot_profile_fill_statistics(s_player_configuration_from_client *cfg)
{
    unsigned short playlist;
    const unsigned int view = bot_profile_playlist_view(&playlist);
    port_bot_stats s;
    port_bot_profiles_get(cfg->xuid, view, &s);

    // as network_leaderboard_build_user_stats builds a player's from the same server columns
    memset(&cfg->global_statistics, 0, sizeof(cfg->global_statistics));
    cfg->global_statistics.valid = true;
    cfg->global_statistics.experience_base = bot_profile_pin(s.experience_base, 0, 0x1ffff);
    cfg->global_statistics.experience_penalty = bot_profile_pin(s.experience_penalty, -0x1ffff, 0x1ffff);
    cfg->global_statistics.highest_skill = bot_profile_pin(s.highest_skill, 1, 50);

    s_player_displayed_statistics &d = cfg->displayed_statistics;
    // a bot that has not played: "first played" is when it was first seen here, and stays so
    const long now = d.valid && d.first_played > 0 ? d.first_played : (long)_time64(0);
    memset(&d, 0, sizeof(d));
    d.valid = true;
    d.ranked_played = bot_profile_pin(s.ranked_played, 0, 0x1ffff);
    d.ranked_completed = bot_profile_pin(s.ranked_completed, 0, 0x1ffff);
    d.ranked_won = bot_profile_pin(s.ranked_won, 0, 0x1ffff);
    d.unranked_played = bot_profile_pin(s.unranked_played, 0, 0x1ffff);
    d.unranked_completed = bot_profile_pin(s.unranked_completed, 0, 0x1ffff);
    d.unranked_won = bot_profile_pin(s.unranked_won, 0, 0x1ffff);
    d.custom_completed = bot_profile_pin(s.custom_completed, 0, 0x1ffff);
    d.custom_won = bot_profile_pin(s.custom_won, 0, 0x1ffff);
    d.first_played = s.first_played > 0 ? s.first_played : now;
    d.last_played = s.last_played > 0 ? s.last_played : now;

    s_queried_player_hopper_statistics &h = cfg->hopper_statistics;
    memset(&h, 0, sizeof(h));
    if (view != 0) {
        h.valid = true;
        h.hopper_identifier = playlist;
        h.mu = 3.0f;    // the TrueSkill numbers are not kept: every player's game uses these then
        h.sigma = 1.0f;
        h.old_skill = bot_profile_pin(s.playlist_skill, 1, 50); // port_bot_profiles_get gave 0s if none in it yet
        h.games_played = bot_profile_pin(s.playlist_played, 0, 0x1ffff);
        h.games_completed = bot_profile_pin(s.playlist_completed, 0, 0x1ffff);
        h.games_won = bot_profile_pin(s.playlist_won, 0, 0x1ffff);
    }
}

// A new bot: its configuration starts as a copy of the host's, so none of the host's numbers may stay.
static void bot_profile_start_statistics(s_player_configuration_from_client *cfg)
{
    // no Bungie.net mark: every person has one (user_interface_controller.cpp), so this is what tells a bot apart
    cfg->bungienet_user = 0;
    memset(&cfg->displayed_statistics, 0, sizeof(cfg->displayed_statistics));
    bot_profile_fill_statistics(cfg);
}

// From port_bots_session_idle on the host, once a second for each session (the party's and matchmaking's are both
// looked after): keeps the server asked about the lobby's bots, and puts their numbers on them again whenever the
// numbers change (an answer arrived, the playlist changed, a match ended). Not during a match: a player's rank does
// not change in the middle of one either.
static struct {
    const c_network_session *session;
    unsigned long checked_ms;
} g_bot_profiles_checked[4];

static bool bot_profiles_due(const c_network_session *session, unsigned long now_ms)
{
    int slot = 0;
    for (int i = 0; i < 4; i++) {
        if (g_bot_profiles_checked[i].session == session) {
            slot = i;
            break;
        }
        if (now_ms - g_bot_profiles_checked[i].checked_ms > now_ms - g_bot_profiles_checked[slot].checked_ms)
            slot = i; // the one looked at longest ago, for a session not seen before
    }
    if (g_bot_profiles_checked[slot].session == session && now_ms - g_bot_profiles_checked[slot].checked_ms < 1000)
        return false;
    g_bot_profiles_checked[slot].session = session;
    g_bot_profiles_checked[slot].checked_ms = now_ms;
    return true;
}

static void bot_profiles_session_update(c_network_session *session)
{
    if (!bot_profiles_due(session, bot_time_ms()))
        return;
    c_network_session_parameters *params = session->get_session_parameters();
    if (params) {
        const long mode = params->m_parameters.session_mode.get();
        if (mode == _network_session_mode_in_game || mode == _network_session_mode_end_game)
            return;
    }
    c_network_session_membership *membership = session->get_session_membership_for_update();
    if (!membership || !membership->has_membership())
        return;

    unsigned short playlist;
    const unsigned int view = bot_profile_playlist_view(&playlist);
    unsigned long long xuids[16];
    unsigned int count = 0;
    for (long pl = membership->get_first_player(); pl != -1 && count < 16; pl = membership->get_next_player(pl)) {
        const unsigned __int64 xuid = membership->get_player_xuid(pl);
        if (bot_profile_persona_of(xuid) >= 0)
            xuids[count++] = xuid;
    }
    if (count == 0)
        return;
    if (session->m_session_class == _network_session_class_xbox_live)
        port_bot_profiles_request(xuids, count, view);

    for (long pl = membership->get_first_player(); pl != -1; pl = membership->get_next_player(pl)) {
        s_network_session_player *player = membership->get_player(pl);
        if (!player || bot_profile_persona_of(player->configuration.client.xuid) < 0)
            continue;
        s_player_configuration_from_client cfg = player->configuration.client;
        bot_profile_fill_statistics(&cfg);
        if (memcmp(&cfg, &player->configuration.client, sizeof(cfg)) == 0)
            continue;
        membership->set_player_properties(pl, player->desired_configuration_version,
            (e_controller_index)player->controller_index, &cfg, player->voice_settings);
        if (bot_log_enabled()) {
            char line[160];
            csnzprintf(line, sizeof(line), "mp-bots: profile %s exp=%ld penalty=%ld highest=%ld view=%u skill=%ld played=%ld\n",
                k_bot_personas[bot_profile_persona_of(cfg.xuid)].name, cfg.global_statistics.experience_base,
                cfg.global_statistics.experience_penalty, cfg.global_statistics.highest_skill, view,
                (long)cfg.hopper_statistics.old_skill,
                cfg.displayed_statistics.ranked_played + cfg.displayed_statistics.unranked_played);
            bot_log(line);
        }
    }
}
