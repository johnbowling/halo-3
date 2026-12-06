// ---- Local geometric cover & shield-economy disengagement ----
// (Included by mp_bots.cpp; not compiled on its own.)
//
// Waypoints are deliberately placed where there is the most open room (maximum clearance), so searching only
// waypoints for cover makes bots sprint 6-9 world units across open ground to another room's center instead of
// stepping 1-3 world units behind the nearest pillar, doorway, crate, or corner.
//
// This module probes the bot's immediate surroundings for real cover geometry first (1.2-4.2 wu away, verified
// walkable on the same floor and breaking LOS from the threat), strongly preferring spots near the objective and
// just behind a corner so the bot can recharge and re-peek naturally. Only when caught in wide-open ground with
// no nearby geometry does the caller fall back to waypoint-graph cover.

// Probes local geometry around `my_pos` for an immediate spot (1.2..4.2 wu) that breaks line-of-sight from
// `threat_pos` without crossing toward the threat. Returns true and fills *out_pos when found.
static bool bot_find_local_cover(const real_point3d &my_pos, const real_point3d &threat_pos, long ignore_unit,
    const real_point3d *keep_near, real_point3d *out_pos)
{
    real_point3d threat_eye = { threat_pos.x, threat_pos.y, threat_pos.z + 0.55f };
    float tx = threat_pos.x - my_pos.x, ty = threat_pos.y - my_pos.y;
    float tlen = sqrtf(tx * tx + ty * ty);
    if (tlen < 0.2f)
        return false;
    tx /= tlen;
    ty /= tlen;
    float threat_yaw = atan2f(ty, tx);

    // Search angles biased sideways and away from the threat (never straight at the shooter).
    // Ordering checks perpendicular duck-behind-corner angles first, then diagonal back, then straight back.
    static const float k_rel_angles[9] = {
        1.57f, -1.57f, 2.09f, -2.09f, 1.15f, -1.15f, 2.62f, -2.62f, 3.14f
    };
    static const float k_radii[3] = { 1.4f, 2.5f, 3.8f };

    // A slightly shifted threat view (1.5 wu sideways each way) so we prefer solid corners over thin posts.
    real_point3d peek_l = { threat_eye.x - ty * 1.5f, threat_eye.y + tx * 1.5f, threat_eye.z };
    real_point3d peek_r = { threat_eye.x + ty * 1.5f, threat_eye.y - tx * 1.5f, threat_eye.z };
    real_vector3d to_pl = { peek_l.x - threat_eye.x, peek_l.y - threat_eye.y, 0.0f };
    real_vector3d to_pr = { peek_r.x - threat_eye.x, peek_r.y - threat_eye.y, 0.0f };
    bool pl_ok = !bot_ray_static(threat_eye, to_pl, 0);
    bool pr_ok = !bot_ray_static(threat_eye, to_pr, 0);

    float walk_k = (g_phys.walk_k > 0.3f) ? g_phys.walk_k : k_bot_steep;
    float best_score = 1e30f;
    bool found = false;
    real_point3d best_pt = my_pos;

    real_point3d my_chest = { my_pos.x, my_pos.y, my_pos.z + 0.52f };

    for (int a = 0; a < 9; a++) {
        float ang = threat_yaw + k_rel_angles[a];
        float ca = cosf(ang), sa = sinf(ang);
        // Check how far we can walk cleanly in this direction without hitting a wall at chest height.
        real_vector3d max_ray = { ca * 4.2f, sa * 4.2f, 0.0f };
        float hit_t = 1.0f;
        float clear_dist = bot_ray_solid(my_chest, max_ray, ignore_unit, &hit_t) ? (hit_t * 4.2f - 0.38f) : 4.2f;
        if (clear_dist < 1.1f)
            continue;

        for (int ri = 0; ri < 3; ri++) {
            float r = k_radii[ri];
            if (r > clear_dist) {
                if (ri > 0 && clear_dist >= k_radii[ri - 1] + 0.4f)
                    r = clear_dist;
                else
                    break;
            }
            real_point3d probe = { my_pos.x + ca * r, my_pos.y + sa * r, my_pos.z + 0.65f };
            real_vector3d down = { 0.0f, 0.0f, -2.0f };
            float ft = 1.0f, flvl = 1.0f;
            if (!bot_ray_solid(probe, down, ignore_unit, &ft, &flvl) || flvl < walk_k)
                continue;
            real_point3d cand = { probe.x, probe.y, probe.z - ft * 2.0f };
            if (fabsf(cand.z - my_pos.z) > 0.9f || bot_out_of_bounds(cand))
                continue;
            // When the walkable surface is ready, prefer spots on verified floor (stops tucking onto ledges/rims).
            if (g_surf.ready && surf_find(cand, 1, 0.9f) < 0)
                continue;
            // Verify ground continuity halfway so we don't pick across a pit or railing gap.
            real_point3d mid = { my_pos.x + ca * (r * 0.5f), my_pos.y + sa * (r * 0.5f), my_pos.z + 0.65f };
            float mt = 1.0f, mlvl = 1.0f;
            if (!bot_ray_solid(mid, down, ignore_unit, &mt, &mlvl) || mlvl < walk_k)
                continue;
            float mid_z = mid.z - mt * 2.0f;
            if (fabsf(mid_z - my_pos.z) > 0.8f || fabsf(cand.z - mid_z) > 0.8f)
                continue;

            // Does solid cover (static world OR Forge crates/structures) block LOS from the threat to `cand`?
            real_vector3d to_low = { cand.x - threat_eye.x, cand.y - threat_eye.y, (cand.z + 0.32f) - threat_eye.z };
            real_vector3d to_hi = { cand.x - threat_eye.x, cand.y - threat_eye.y, (cand.z + 0.65f) - threat_eye.z };
            if (!bot_ray_solid(threat_eye, to_low, ignore_unit, 0) || !bot_ray_solid(threat_eye, to_hi, ignore_unit, 0))
                continue;

            // Score: closer is much better (fast duck behind corner), solid against slight enemy strafe is better,
            // and staying near the objective (e.g., hill) is rewarded.
            float score = r * 1.1f;
            if (pl_ok) {
                real_vector3d to_c = { cand.x - peek_l.x, cand.y - peek_l.y, (cand.z + 0.62f) - peek_l.z };
                if (!bot_ray_solid(peek_l, to_c, ignore_unit, 0))
                    score += 1.4f;
            }
            if (pr_ok) {
                real_vector3d to_c = { cand.x - peek_r.x, cand.y - peek_r.y, (cand.z + 0.62f) - peek_r.z };
                if (!bot_ray_solid(peek_r, to_c, ignore_unit, 0))
                    score += 1.4f;
            }
            if (keep_near) {
                float lost = vec_dist_2d(cand, *keep_near) - vec_dist_2d(my_pos, *keep_near);
                if (lost > 0.0f)
                    score += lost * 0.85f;
            }
            if (score < best_score) {
                best_score = score;
                best_pt = cand;
                found = true;
            }
            // Once we found solid local cover along this angle, no need to test further out on the same ray.
            break;
        }
    }

    if (found) {
        *out_pos = best_pt;
        return true;
    }
    return false;
}

// Halo shield-economy disengagement check: should this bot break off to nearby cover to recharge, or stay in the
// fight? Stops bots from turning their backs and sprinting away at 65% shields, at point-blank range, or when
// contesting a hill with comparable shields.
static bool bot_should_disengage_for_cover(float cur_shield, bool has_enemy, float enemy_shield, float enemy_dist,
    bool holding_melee_only, bool in_objective_area, bool objective_push, bool recently_hit, int nearby_enemies)
{
    if (holding_melee_only) {
        // Inside close melee/footsies range, stay in the fight; caught in the open against distant fire with low
        // shields, duck behind cover to recharge and force an ambush instead of W-keying to death.
        if (has_enemy && enemy_dist < 4.8f)
            return false;
        return cur_shield <= 0.35f && (recently_hit || (has_enemy && enemy_dist >= 4.8f));
    }
    // Healthy shields: keep fighting.
    if (cur_shield > 0.38f)
        return false;
    // Don't turn our back on a point-blank enemy or an enemy who is also one-shot — finish the duel!
    if (has_enemy && enemy_dist < 2.4f)
        return false;
    if (has_enemy && enemy_shield <= 0.15f && cur_shield > 0.02f && enemy_dist < 14.0f)
        return false;
    // Taking fire from someone we can't even see while shields are low: duck behind cover immediately.
    if (!has_enemy)
        return recently_hit && cur_shield <= (in_objective_area ? 0.25f : 0.38f);
    // Outnumbered while low: break LOS behind nearby cover.
    if (nearby_enemies >= 2 && cur_shield <= (in_objective_area ? 0.25f : 0.38f))
        return true;
    // Inside a hill/territory with comparable shields: fight for the hill instead of abandoning it.
    if (in_objective_area)
        return (cur_shield <= 0.12f) || (cur_shield <= 0.22f && enemy_shield >= cur_shield + 0.30f);
    if (objective_push)
        return (cur_shield <= 0.18f) || (cur_shield <= 0.30f && enemy_shield >= cur_shield + 0.28f);
    // Standard duel: disengage behind nearby corner when shields are popped or clearly behind.
    return (cur_shield <= 0.22f) || (cur_shield <= 0.35f && enemy_shield >= cur_shield + 0.25f);
}
