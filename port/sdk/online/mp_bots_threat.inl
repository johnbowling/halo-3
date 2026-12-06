// Who matters most, and what has not been working: sizing up each enemy in sight, and remembering where this bot's
// own attempts keep ending. (Part of mp_bots.cpp, which includes this file. It is not compiled on its own.)
//
// Until this was written a bot fought whoever was nearest. A player does not: someone in a Wraith two hundred feet
// off matters more than someone with a pistol at fifty, the one running off with the flag matters more than either,
// and an enemy who can do nothing from where he stands is not worth leaving the objective for. Each enemy the bot
// can see is given three figures, all from what a player could see for himself:
//   danger  what he can do to this bot from where he is: his weapon at that distance, or the vehicle he is in and
//           the seat he has in it, more if he is looking this way or has just hit the bot
//   value   what stopping him is worth to the side: anyone is worth something, the one carrying the flag, the bomb
//           or the ball, the VIP or the juggernaut a great deal, someone standing in the place this bot is minding more
//   chance  what this bot can do to him with what it has in its hands, at that distance and through that armour
// The one the bot shoots at is the one for whom danger and value together are highest, in so far as it has a chance
// against him: nobody empties a rifle at a tank while a man with a shotgun walks up. What the bot does besides
// shooting goes by the same figures (in mp_bots.cpp): someone who is no danger and no prize does not stop a bot
// with a job to do; a vehicle it cannot hurt and that can hurt it is boarded if it is slow and near, and otherwise
// got out of the sight of.

enum {
    _threat_foot = 0,
    _threat_light, // a vehicle whose crew can be shot (Mongoose, Warthog, Ghost, Chopper)
    _threat_heavy, // one that shrugs off small arms (Wraith, Scorpion)
    _threat_air,
};

struct s_bot_threat {
    int kind;
    float danger, value, chance, attention;
    long vehicle;        // what he is in, or NONE
    int seat_role;
    float vehicle_speed;
    float facing;        // 1 looking straight at the bot, -1 straight away
    float relevance;     // what fighting him does for winning (mp_bots_game.inl): 1 in Slayer
};

static void bot_assess_threat(long now_tick, const s_bot_brain &brain, const real_point3d &my_pos,
    const s_bot_weapon_use &my_use, bool my_gun_empty, long other_handle, long other_unit_index, const unit_datum *eu,
    const real_point3d &epos, float dist, bool weak, const s_bot_view *view, float sight_range,
    const s_bot_visual_contact *contact, s_bot_threat *out)
{
    memset(out, 0, sizeof(*out));
    out->vehicle = NONE;
    int other_abs = (int)(other_handle & 0xFFFF);

    // What he is holding, at this distance.
    float gun = 0.5f;
    {
        signed char slot = eu->unit.current_weapon_set.weapon_indices[0];
        long wi = (slot >= 0 && slot < 4) ? eu->unit.weapon_object_indices[slot] : NONE;
        const object_datum *w = (wi != NONE)
            ? (const object_datum *)object_try_and_get_unsafe_and_verify_type(wi, _object_mask_weapon) : 0;
        real_point3d weapon_pos = epos;
        if (w && view)
            object_get_origin(wi, &weapon_pos);
        if (w && (!view || bot_observes_point(*view, weapon_pos, other_unit_index))) {
            s_bot_weapon_use their;
            bot_weapon_use(w->definition_index, weapon_is_melee_only(wi), &their);
            if (their.valid)
                gun = bot_weapon_effect(their, dist) * clampf(their.power * 1.8f, 0.5f, 2.5f);
        }
    }
    // Is he looking this way?
    float tx = my_pos.x - epos.x, ty = my_pos.y - epos.y;
    float tl = sqrtf(tx * tx + ty * ty);
    const real_vector3d &facing_direction = view ? eu->object.forward : eu->unit.aiming_vector;
    float facing = (tl > 0.1f) ? (facing_direction.i * tx + facing_direction.j * ty) / tl : 1.0f;
    out->facing = facing;
    float danger = gun * (facing > 0.85f ? 1.2f : (facing < 0.0f ? 0.6f : 1.0f));

    // In a vehicle: the seat is what counts, and what gets through to him.
    float armour = 1.0f;
    if (eu->object.parent_object_index != NONE) {
        long root = object_get_ultimate_parent(other_unit_index);
        const s_bot_vehicle *v = veh_find(root);
        if (v && veh_can_see(view, *v, sight_range)) {
            const s_bot_seat *s = veh_seat_of(*v, eu->object.parent_object_index, eu->unit.parent_seat_index);
            int role = s ? (int)s->role : _veh_seat_passenger;
            bool heavy = (v->cls >= 3);
            out->vehicle = root;
            out->seat_role = role;
            const real_vector3d &motion = contact ? contact->velocity : v->vel;
            out->vehicle_speed = contact ? sqrtf(motion.i * motion.i + motion.j * motion.j + motion.k * motion.k) : v->speed;
            out->kind = veh_type_flies(v->type) ? _threat_air : (heavy ? _threat_heavy : _threat_light);
            // (A vehicle's guns carry a long way: all they can do out to 45 world units, less beyond.)
            float range = dist < 45.0f ? 1.0f : (dist < 85.0f ? 1.0f - (dist - 45.0f) / 40.0f * 0.6f : 0.4f);
            if (role == _veh_seat_driver && veh_type_driver_armed(v->type)) {
                danger = (heavy ? 3.6f : 2.6f) * range;
            } else if (role == _veh_seat_gunner) {
                danger = 2.8f * range;
            } else if (role == _veh_seat_driver) {
                // Nothing to fire: what he can do is run the bot over, when he is coming this way.
                float closing = (tl > 0.1f) ? (motion.i * tx + motion.j * ty) / tl : 0.0f;
                danger = (dist < 16.0f && closing > 3.0f) ? 2.2f : 0.3f;
            } else {
                danger *= 0.8f;
            }
            // (A gun pointing the other way is a good deal less to worry about, and a chance to move.)
            if (facing < 0.0f && (role == _veh_seat_gunner || (role == _veh_seat_driver && veh_type_driver_armed(v->type))))
                danger *= 0.6f;
            armour = heavy ? 0.12f : 0.6f;
            // (Something that takes a vehicle apart: a rocket, a laser, a missile.)
            if (my_use.valid && my_use.shot_damage >= 700.0f && my_use.reach >= 8.0f)
                armour = 1.0f;
        }
    }
    if (other_abs == brain.last_attacker_abs && now_tick - brain.last_damage_tick <= 60)
        danger *= 1.4f;

    float chance = (my_use.valid && !my_gun_empty) ? bot_weapon_effect(my_use, dist) * armour : 0.0f;
    if (weak)
        chance = clampf(chance * 1.5f + 0.15f, 0.0f, 1.0f);

    float value = 1.0f;
    if (const auto *objective = bot_carried_objective(other_handle)) {
        real_point3d item_pos = epos;
        if (view)
            object_get_origin(objective->weapon_index, &item_pos);
        if (!view || bot_observes_point(*view, item_pos, other_unit_index))
            value += 2.0f;
    }
    if (brain.task.kind == _bot_task_hunt && other_abs == brain.task.player_abs)
        value += 2.0f;
    if ((brain.task.kind == _bot_task_guard || brain.task.kind == _bot_task_stand || brain.task.kind == _bot_task_escort) &&
        vec_dist(epos, brain.task.pos) < brain.task.radius + 5.0f)
    {
        value += 1.0f;
    }
    if (weak)
        value += 0.3f;
    if (value > 4.0f)
        value = 4.0f;

    out->danger = danger;
    out->value = value;
    out->chance = chance;
    // (The last part keeps two enemies who are otherwise alike in order of nearness.)
    out->attention = (danger + value) * (0.25f + 0.75f * chance) + 0.8f / (1.0f + dist * 0.25f);
}

// ---- What has not been working ----
// A bot remembers where its last few lives ended. One death somewhere is bad luck; two or three in the same part
// of the map are a way that does not work, and the next route is bent well clear of it: round the other side, or
// by another floor. This is the bot's own memory, on top of what its side has learned of where people die
// (danger_note), and it fades in three minutes. (Kept outside the brain, which starts afresh with each life.)
static const long k_bot_fail_memory_ticks = 5400;
static const float k_bot_fail_radius = 9.0f;

struct s_bot_fails {
    real_point3d pos[4];
    long tick[4]; // 0: empty
    int next;
};
static s_bot_fails g_bot_fails[16];

// Returns how many of the earlier ones were in the same part of the map.
static int bot_adapt_note_death(int abs, const real_point3d &pos, long now_tick)
{
    if (abs < 0 || abs >= 16)
        return 0;
    s_bot_fails &f = g_bot_fails[abs];
    int alike = 0;
    for (int i = 0; i < 4; i++) {
        if (f.tick[i] != 0 && (now_tick < f.tick[i] || now_tick - f.tick[i] > k_bot_fail_memory_ticks))
            f.tick[i] = 0; // (faded, or left from another match)
        if (f.tick[i] != 0 && vec_dist(f.pos[i], pos) < k_bot_fail_radius)
            alike++;
    }
    int slot = f.next++ & 3;
    f.pos[slot] = pos;
    f.tick[slot] = now_tick > 0 ? now_tick : 1;
    return alike;
}

// The places to keep clear of on the next route, and how much each counts. Returns how many.
static int bot_adapt_marks(int abs, long now_tick, real_point3d *pos, float *weight)
{
    if (abs < 0 || abs >= 16)
        return 0;
    const s_bot_fails &f = g_bot_fails[abs];
    bool live[4];
    for (int i = 0; i < 4; i++)
        live[i] = (f.tick[i] != 0 && now_tick >= f.tick[i] && now_tick - f.tick[i] <= k_bot_fail_memory_ticks);
    int n = 0;
    for (int i = 0; i < 4; i++) {
        if (!live[i])
            continue;
        int alike = 0;
        for (int j = 0; j < 4; j++) {
            if (j != i && live[j] && vec_dist(f.pos[i], f.pos[j]) < k_bot_fail_radius)
                alike++;
        }
        pos[n] = f.pos[i];
        weight[n] = (alike == 0) ? 0.5f : 2.5f * (float)alike;
        n++;
    }
    return n;
}
