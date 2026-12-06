// ---- Decoupled human gaze: looking down sightlines, pre-aiming corners, and watching open lanes ----
// (Included by mp_bots.cpp; not compiled on its own.)
//
// A player does not stare at the floor two steps in front of their feet, and does not stare into a blank wall while
// holding a hill or a corner. Outside an active gunfight (and outside forced looks like boarding a vehicle or throwing
// a flush grenade), this module chooses where the bot's crosshair rests:
//
//   1. Corridor & corner pre-aim (travel): looks ahead down the route's corridor at head/chest height. When a turn
//      is coming up, aims at the corner opening ("slicing the pie") and begins turning smoothly into the new lane as
//      soon as it opens into sight, instead of snapping after reaching the waypoint.
//   2. Contextual glancing (travel): every second or two on open ground, glances briefly toward a relevant threat lane
//      (where an enemy was last seen, a teammate's fight, or the objective) if that direction actually has an open
//      sightline and is roughly forward/sideways, then returns cleanly to the travel lane.
//   3. Open-lane watching (holding / guarding / behind cover): probes real sightlines around the bot and sweeps
//      between genuine doorways and lanes weighted toward the expected threat, never staring at a wall.
//   4. Off-mesh traversal gaze: faces the landing on jump takeoffs, and looks into the destination sightline once
//      airborne on a lift, man cannon, or drop.

struct s_gaze_ctx {
    long now_tick;
    int abs;                   // 0..15
    long unit_index;
    real_point3d my_pos;
    real_point3d my_eye;
    float cur_yaw;
    float cur_pitch;
    bool holding;              // holding a perch, hill, or guard post
    bool at_cover;             // tucked behind cover while recovering shields
    bool look_where_going;     // carrying objective under fire: keep eyes down the escape lane
    bool on_ground;
    bool launched;             // airborne from a lift or man cannon
    bool leap_active;          // executing an off-mesh jump/climb/gap
    real_point3d leap_land;
    // Route look-ahead supplied by the navigation layer (funnel/corridor points).
    bool has_lookahead;
    real_point3d look_near;    // ~3-4 wu ahead (or upcoming corner/portal)
    real_point3d look_far;     // ~7-12 wu ahead (past the corner, or further down the corridor)
    bool has_corner;           // path bends sharply between look_near and look_far
    real_point3d nav_target;   // fallback movement target when no route look-ahead is available
    bool has_nav_target;
    // Contextual awareness (nothing the bot's side hasn't observed).
    bool has_threat;           // cover threat, guard alert, or recent lost enemy
    real_point3d threat_pos;
    bool has_enemy_area;       // general direction of enemy presence / objective pressure
    real_point3d enemy_area_pos;
    float positional;          // 0..1 personality: positional players pre-aim tighter and hold lanes longer
};

struct s_bot_gaze_state {
    long unit_index;
    long last_tick;
    // Travel glancing (brief checks down side lanes / threat angles without jittering).
    bool glancing;
    float glance_yaw;
    float glance_pitch;
    long glance_until_tick;
    long glance_cooldown_tick;
    // Holding / cover open-lane watch (sweeping real sightlines instead of random angles).
    bool watch_valid;
    float watch_yaw;
    float watch_pitch;
    float prev_watch_yaw;
    long watch_next_tick;
    // Corner visibility cache (avoids casting the far-corner ray every single tick).
    long corner_check_tick;
    bool corner_far_clear;
};
static s_bot_gaze_state g_bot_gaze[16];

static void bot_gaze_reset(int abs, long unit_index)
{
    if (abs < 0 || abs >= 16)
        return;
    memset(&g_bot_gaze[abs], 0, sizeof(g_bot_gaze[abs]));
    g_bot_gaze[abs].unit_index = unit_index;
}

// Measures how far an eye-level ray in `yaw` travels before hitting static level geometry (up to `max_dist`).
static float gaze_sight_depth(const real_point3d &eye, float yaw, float pitch_sin, float max_dist)
{
    float horiz = sqrtf(clampf(1.0f - pitch_sin * pitch_sin, 0.01f, 1.0f));
    real_vector3d ray = { cosf(yaw) * horiz * max_dist, sinf(yaw) * horiz * max_dist, pitch_sin * max_dist };
    float t = 1.0f;
    if (!bot_ray_static(eye, ray, &t))
        return max_dist;
    return t * max_dist;
}

// Gentle, natural head-height pitch toward a world point (floors are +0.52 wu to chest/head height; never stares at feet).
static float gaze_natural_pitch(const real_point3d &eye, const real_point3d &target, float max_up, float max_down)
{
    float dx = target.x - eye.x, dy = target.y - eye.y;
    float hdist = sqrtf(dx * dx + dy * dy);
    if (hdist < 0.4f)
        return 0.0f;
    float dz = (target.z + 0.52f) - eye.z;
    // Dampen short-range vertical dips so walking down a step or close to a portal keeps crosshair near horizon.
    float eff_dist = (hdist < 3.0f) ? 3.0f : hdist;
    float raw = atan2f(dz, eff_dist);
    return clampf(raw * 0.85f, -max_down, max_up);
}

// Picks an open sightline to watch while holding a position, guarding, or peeking from cover.
// Probes candidate directions so the bot sweeps real doorways and lanes, never staring into a wall.
static void gaze_pick_watch_lane(s_bot_gaze_state &st, const s_gaze_ctx &c, bool cover_peek)
{
    const float k_probe = 18.0f;
    float cand_yaw[10];
    float cand_pitch[10];
    float cand_bonus[10];
    int n = 0;

    // 8 compass bearings offset slightly so bots don't all snap to identical cardinal angles.
    float base_off = bot_rand_float() * (k_two_pi / 8.0f);
    for (int i = 0; i < 8; i++) {
        cand_yaw[n] = wrap_yaw(base_off + (float)i * (k_two_pi / 8.0f));
        cand_pitch[n] = 0.0f;
        cand_bonus[n] = 0.0f;
        n++;
    }
    // Direct bearing to known threat (recent attacker, cover threat, guard alert).
    if (c.has_threat) {
        float dx = c.threat_pos.x - c.my_eye.x, dy = c.threat_pos.y - c.my_eye.y;
        if (dx * dx + dy * dy > 0.5f) {
            cand_yaw[n] = wrap_yaw(atan2f(dy, dx));
            cand_pitch[n] = gaze_natural_pitch(c.my_eye, c.threat_pos, 0.45f, 0.45f);
            cand_bonus[n] = cover_peek ? 1.8f : 1.4f;
            n++;
        }
    }
    // Direct bearing to general enemy/objective activity.
    if (c.has_enemy_area) {
        float dx = c.enemy_area_pos.x - c.my_eye.x, dy = c.enemy_area_pos.y - c.my_eye.y;
        if (dx * dx + dy * dy > 0.5f) {
            cand_yaw[n] = wrap_yaw(atan2f(dy, dx));
            cand_pitch[n] = gaze_natural_pitch(c.my_eye, c.enemy_area_pos, 0.45f, 0.45f);
            cand_bonus[n] = 1.0f;
            n++;
        }
    }

    float threat_yaw = 0.0f;
    bool have_ref = false;
    if (c.has_threat) {
        threat_yaw = atan2f(c.threat_pos.y - c.my_eye.y, c.threat_pos.x - c.my_eye.x);
        have_ref = true;
    } else if (c.has_enemy_area) {
        threat_yaw = atan2f(c.enemy_area_pos.y - c.my_eye.y, c.enemy_area_pos.x - c.my_eye.x);
        have_ref = true;
    }

    int best = -1;
    float best_score = -1e9f;
    float best_depth = 0.0f;
    for (int i = 0; i < n; i++) {
        float depth = gaze_sight_depth(c.my_eye, cand_yaw[i], sinf(cand_pitch[i]), k_probe);
        // Reject blank walls right in front of the bot unless every direction is cramped.
        float score = (depth < 2.2f) ? (-10.0f + depth) : clampf(depth, 0.0f, 16.0f) * 0.22f;
        score += cand_bonus[i];
        if (have_ref) {
            float align = cosf(angle_diff(cand_yaw[i], threat_yaw));
            if (cover_peek) {
                // Behind cover: prefer the open lane closest to the corner where the pursuer will appear
                // (not directly into the wall blocking the threat, and not 180 deg away).
                score += (depth >= 2.8f) ? (align * 2.2f) : (align * 0.3f);
            } else {
                score += align * 1.4f;
            }
        }
        // Encourage sweeping between distinct open lanes rather than staring forever at one angle.
        if (st.watch_valid) {
            float delta = fabsf(angle_diff(cand_yaw[i], st.watch_yaw));
            if (delta < 0.45f)
                score -= cover_peek ? 0.5f : 1.3f;
            else if (delta > 0.7f && delta < 2.1f)
                score += 0.4f;
        }
        score += bot_rand_float() * 0.75f;
        if (score > best_score) {
            best_score = score;
            best = i;
            best_depth = depth;
        }
    }

    if (best >= 0) {
        st.prev_watch_yaw = st.watch_yaw;
        st.watch_yaw = wrap_yaw(cand_yaw[best] + bot_rand_signed() * 0.08f);
        float p = cand_pitch[best];
        // If watching a long open lane without a specific threat height, check slightly down on high ground
        // so perch holders naturally watch the floor below rather than the ceiling.
        if (fabsf(p) < 0.05f && best_depth > 7.0f && c.has_enemy_area) {
            float ed = vec_dist_2d(c.my_pos, c.enemy_area_pos);
            if (ed > 3.0f && fabsf(angle_diff(st.watch_yaw, threat_yaw)) < 0.8f)
                p = clampf((c.enemy_area_pos.z + 0.52f - c.my_eye.z) / ed * 0.75f, -0.40f, 0.35f);
        }
        st.watch_pitch = clampf(p, -0.45f, 0.45f);
        st.watch_valid = true;
    }
    long dwell = cover_peek
        ? (35 + (long)(bot_rand() % 35u))
        : (48 + (long)(bot_rand() % 55u) + (long)(c.positional * 25.0f));
    st.watch_next_tick = c.now_tick + dwell;
}

// Computes natural, decoupled (desired_yaw, desired_pitch) when the bot is not actively aiming at a visible enemy.
// Returns true if it set desired_yaw/desired_pitch.
static bool bot_gaze_compute(const s_gaze_ctx &c, float *out_yaw, float *out_pitch)
{
    if (c.abs < 0 || c.abs >= 16)
        return false;
    s_bot_gaze_state &st = g_bot_gaze[c.abs];
    if (st.unit_index != c.unit_index || c.now_tick < st.last_tick || c.now_tick - st.last_tick > 90)
        bot_gaze_reset(c.abs, c.unit_index);
    st.last_tick = c.now_tick;

    // 1. Off-mesh jump/climb takeoff: commit gaze squarely toward the landing point.
    if (c.leap_active && c.on_ground) {
        float dx = c.leap_land.x - c.my_eye.x, dy = c.leap_land.y - c.my_eye.y;
        if (dx * dx + dy * dy > 0.1f) {
            *out_yaw = wrap_yaw(atan2f(dy, dx));
            *out_pitch = gaze_natural_pitch(c.my_eye, c.leap_land, 0.35f, 0.30f);
            st.glancing = false;
            return true;
        }
    }

    // 2. Airborne from a grav lift or man cannon: look ahead toward the destination / threat lane, not down at the pad.
    if (c.launched && !c.on_ground) {
        real_point3d aim = c.has_lookahead ? c.look_far
                         : c.has_threat ? c.threat_pos
                         : c.has_nav_target ? c.nav_target : c.my_pos;
        float dx = aim.x - c.my_eye.x, dy = aim.y - c.my_eye.y;
        if (dx * dx + dy * dy > 0.5f) {
            *out_yaw = wrap_yaw(atan2f(dy, dx));
            *out_pitch = gaze_natural_pitch(c.my_eye, aim, 0.30f, 0.35f);
            st.glancing = false;
            return true;
        }
    }

    // 3. Behind cover or holding a position (hill, perch, guard post): sweep actual open sightlines.
    if (c.at_cover || c.holding) {
        st.glancing = false;
        if (!st.watch_valid || c.now_tick >= st.watch_next_tick)
            gaze_pick_watch_lane(st, c, c.at_cover);
        if (st.watch_valid) {
            *out_yaw = st.watch_yaw;
            *out_pitch = st.watch_pitch;
            return true;
        }
    } else {
        // Leaving a hold/cover state: force a fresh lane pick next time we stop.
        st.watch_valid = false;
    }

    // 4. Travelling: sightline-aligned corridor look + corner pre-aim ("slicing the pie") + occasional threat glance.
    if (!c.has_lookahead && !c.has_nav_target)
        return false;

    real_point3d focus = c.nav_target;
    float travel_yaw = c.cur_yaw;
    bool tight_corner = false;

    if (c.has_lookahead) {
        float d_near = vec_dist_2d(c.my_pos, c.look_near);
        if (c.has_corner) {
            // Check every 4 ticks whether the lane past the upcoming corner is already opening into view.
            if (c.now_tick - st.corner_check_tick >= 4 || c.now_tick < st.corner_check_tick) {
                st.corner_check_tick = c.now_tick;
                real_vector3d to_far = {
                    c.look_far.x - c.my_eye.x,
                    c.look_far.y - c.my_eye.y,
                    (c.look_far.z + 0.52f) - c.my_eye.z
                };
                st.corner_far_clear = !bot_ray_static(c.my_eye, to_far, 0);
            }
            if (st.corner_far_clear || d_near < 1.6f) {
                // Corner is open or we're right on it: lead the crosshair smoothly into the new lane early.
                focus = c.look_far;
            } else {
                // Approaching a blind corner: pre-aim just past the corner lip toward the opening lane.
                float bx = c.look_far.x - c.look_near.x, by = c.look_far.y - c.look_near.y;
                float bl = sqrtf(bx * bx + by * by);
                float bias = clampf(1.2f - d_near * 0.15f, 0.25f, 1.0f);
                focus = c.look_near;
                if (bl > 0.2f) {
                    focus.x += bx / bl * bias;
                    focus.y += by / bl * bias;
                    focus.z = c.look_near.z + (c.look_far.z - c.look_near.z) * clampf(bias / bl, 0.0f, 0.4f);
                }
                tight_corner = (d_near < 4.5f);
            }
        } else {
            // Straight or gentle corridor: look well down the lane at look_far instead of staring near our feet.
            focus = (vec_dist_2d(c.my_pos, c.look_far) > 1.5f) ? c.look_far : c.look_near;
        }
    }

    float fdx = focus.x - c.my_eye.x, fdy = focus.y - c.my_eye.y;
    float fhdist = sqrtf(fdx * fdx + fdy * fdy);
    if (fhdist > 0.25f)
        travel_yaw = wrap_yaw(atan2f(fdy, fdx));
    float travel_pitch = gaze_natural_pitch(c.my_eye, focus, 0.42f, 0.35f);

    // Cancel any active glance when rounding a tight corner or carrying the objective under fire.
    if (st.glancing && (tight_corner || c.look_where_going || c.now_tick >= st.glance_until_tick ||
                        fabsf(angle_diff(travel_yaw, st.glance_yaw)) > 1.9f))
    {
        st.glancing = false;
    }

    // Periodically glance toward an open threat/activity lane while traversing straight open ground.
    if (!st.glancing && !tight_corner && !c.look_where_going && c.now_tick >= st.glance_cooldown_tick &&
        (c.has_threat || c.has_enemy_area))
    {
        st.glance_cooldown_tick = c.now_tick + 38 + (long)(bot_rand() % 38u);
        const real_point3d &interest = c.has_threat ? c.threat_pos : c.enemy_area_pos;
        float id = vec_dist_2d(c.my_pos, interest);
        if (id > 4.0f && id < 45.0f) {
            float iyaw = wrap_yaw(atan2f(interest.y - c.my_eye.y, interest.x - c.my_eye.x));
            float off = fabsf(angle_diff(travel_yaw, iyaw));
            // Only glance at angles meaningfully off our current travel axis, yet still forward/sideways (not backwards).
            if (off > 0.35f && off < 1.65f) {
                float ipitch = gaze_natural_pitch(c.my_eye, interest, 0.42f, 0.35f);
                if (gaze_sight_depth(c.my_eye, iyaw, sinf(ipitch), 12.0f) > 4.5f) {
                    st.glancing = true;
                    st.glance_yaw = iyaw;
                    st.glance_pitch = ipitch;
                    st.glance_until_tick = c.now_tick + 18 + (long)(bot_rand() % 20u);
                }
            }
        }
    }

    if (st.glancing) {
        *out_yaw = st.glance_yaw;
        *out_pitch = st.glance_pitch;
    } else {
        *out_yaw = travel_yaw;
        *out_pitch = travel_pitch;
    }
    return true;
}
