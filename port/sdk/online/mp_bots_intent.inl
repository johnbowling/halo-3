// ---- Phase 5: Intent Commitment & Hysteresis ----
// (Included by mp_bots.cpp; not compiled on its own.)
//
// Replaces tick-by-tick flip-flopping with human "assess -> commit -> execute -> re-assess" pacing:
//   1. Cover commitment & anti-oscillation: once a bot commits to ducking behind cover, it avoids repicking
//      a new corner every 0.5 s (min 35-tick repick cooldown, capped at 2 repicks before standing and fighting)
//      and enforces a short post-exit hysteresis cooldown (60 ticks, or 90 after failed repicks) so bots
//      never dither back and forth across a hill/doorway edge unless they drop to one-shot shields (<= 0.12).
//   2. Non-combat travel commitment: between fights, non-urgent destinations (roam, gunfire, chase, plans,
//      optional pickups) are held for a short commitment window (60 ticks / 2 s) instead of whipping 180 deg
//      mid-stride when two low-priority pulls flicker. Enemies, cover, vehicles, carrying, high-priority
//      objectives, and stuck recovery always preempt immediately.

enum {
    _intent_none = 0,
    _intent_objective = 1,
    _intent_pickup = 2,
    _intent_plan = 3,
    _intent_chase = 4,
    _intent_action = 5,
    _intent_roam = 6,
};

struct s_bot_intent_state {
    long unit_index;
    long last_tick;
    // Cover commitment & hysteresis
    bool in_cover;
    long cover_enter_tick;
    long cover_repick_after;
    long cover_cooldown_until;
    int cover_repick_count;
    // Travel-goal commitment
    int travel_kind;
    real_point3d travel_pos;
    int travel_mode;
    long travel_commit_until;
    float travel_best_dist;
    long travel_progress_tick;
};

static s_bot_intent_state g_bot_intent[16];

static s_bot_intent_state &bot_intent_get(int abs_idx, long unit_index, long now_tick)
{
    s_bot_intent_state &s = g_bot_intent[abs_idx & 15];
    if (s.unit_index != unit_index || now_tick < s.last_tick || now_tick - s.last_tick > 180) {
        memset(&s, 0, sizeof(s));
        s.unit_index = unit_index;
    }
    s.last_tick = now_tick;
    return s;
}

static bool bot_intent_allow_cover_enter(int abs_idx, long unit_index, long now_tick, float cur_shield, bool shy)
{
    const s_bot_intent_state &s = bot_intent_get(abs_idx, unit_index, now_tick);
    if (shy || cur_shield <= 0.12f)
        return true;
    return now_tick >= s.cover_cooldown_until;
}

static void bot_intent_on_cover_enter(int abs_idx, long unit_index, long now_tick)
{
    s_bot_intent_state &s = bot_intent_get(abs_idx, unit_index, now_tick);
    s.in_cover = true;
    s.cover_enter_tick = now_tick;
    s.cover_repick_after = now_tick + 35;
    s.cover_repick_count = 0;
    s.travel_kind = _intent_none;
}

static void bot_intent_on_cover_exit(int abs_idx, long unit_index, long now_tick, bool failed_no_cover)
{
    s_bot_intent_state &s = bot_intent_get(abs_idx, unit_index, now_tick);
    s.in_cover = false;
    s.cover_cooldown_until = now_tick + (failed_no_cover ? 90 : 60);
}

// Gates cover repicks so a bot behind a pillar/corner doesn't ping-pong between two spots every 0.5 s.
// Returns true if a repick is permitted right now. Sets *out_give_up = true if the repick cap is reached
// (caller should drop cover and stand & fight).
static bool bot_intent_allow_cover_repick(int abs_idx, long unit_index, long now_tick, bool has_cover, bool exposed,
    bool *out_give_up)
{
    *out_give_up = false;
    s_bot_intent_state &s = bot_intent_get(abs_idx, unit_index, now_tick);
    if (!has_cover) {
        s.cover_repick_after = now_tick + 35;
        return true;
    }
    if (!exposed)
        return false;
    if (now_tick < s.cover_repick_after)
        return false;
    if (s.cover_repick_count >= 2) {
        *out_give_up = true;
        return false;
    }
    s.cover_repick_count++;
    s.cover_repick_after = now_tick + 35;
    return true;
}

// Stabilizes non-combat travel destinations so bots follow through on a stride instead of flipping 180 deg
// between two low-priority pulls. Combat, cover, vehicles, carrying, high-priority objectives, and stuck
// recovery bypass and clear the commitment immediately.
static void bot_intent_arbitrate_travel(int abs_idx, long unit_index, long now_tick, const real_point3d &my_pos,
    bool urgent_override, bool just_stuck, int cand_kind, real_point3d *io_target, int *io_mode)
{
    s_bot_intent_state &s = bot_intent_get(abs_idx, unit_index, now_tick);
    if (urgent_override || just_stuck || cand_kind == _intent_none) {
        s.travel_kind = _intent_none;
        return;
    }
    if (s.travel_kind != _intent_none) {
        float dist_cur = vec_dist(my_pos, s.travel_pos);
        bool arrived = (vec_dist_2d(my_pos, s.travel_pos) < 1.8f && fabsf(my_pos.z - s.travel_pos.z) < 1.6f);
        if (dist_cur < s.travel_best_dist - 0.8f) {
            s.travel_best_dist = dist_cur;
            s.travel_progress_tick = now_tick;
        }
        bool stalled = (now_tick - s.travel_progress_tick >= 90);
        // Same destination area (e.g. a moving chase target or refined node): smoothly track without resetting.
        bool same_area = (cand_kind == s.travel_kind && vec_dist_2d(*io_target, s.travel_pos) < 3.5f);
        // Strictly higher-priority objective/pickup preempts casual roaming/gunfire.
        bool higher_urgent = (cand_kind <= _intent_pickup && cand_kind < s.travel_kind);
        if (same_area) {
            s.travel_pos = *io_target;
            s.travel_mode = *io_mode;
            return;
        }
        if (!arrived && !stalled && !higher_urgent && now_tick < s.travel_commit_until) {
            *io_target = s.travel_pos;
            *io_mode = s.travel_mode;
            return;
        }
    }
    s.travel_kind = cand_kind;
    s.travel_pos = *io_target;
    s.travel_mode = *io_mode;
    s.travel_commit_until = now_tick + 60;
    s.travel_best_dist = vec_dist(my_pos, *io_target);
    s.travel_progress_tick = now_tick;
}
