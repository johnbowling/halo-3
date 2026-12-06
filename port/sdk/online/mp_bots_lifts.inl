// ---- Lifts, man cannons, and teleporters: discovered from Halo 3's own tags and game state ----
// (Included by mp_bots.cpp; not compiled on its own.)
//
// Nothing here is per-map:
//   - Teleporters are read directly from multiplayer object properties (types 9 two-way, 10 sender, 11 receiver,
//     matched by teleporter_channel and player passability), using the game's own destination helper.
//   - Grav lifts and man cannons are discovered by inspecting every active map object's physics_model_definition
//     for player-affecting phantom acceleration volumes (s_physics_model_phantom_type), reading their exact launch
//     marker axis, axial acceleration / maximum velocity, and physics bounding box, then integrating the Spartan's
//     actual trajectory under g_phys.gravity to find the landing floor(s).
//
// Works identically on every stock map and every Forge map (including dynamic Forge lifts and teleporters).

#define BOT_MAX_PORTAL_LINKS 128

enum {
    _bot_portal_teleporter = 1,
    _bot_portal_lift = 2,
    _bot_portal_cannon = 3,
};

struct s_bot_portal_link {
    unsigned char kind;
    long source_object;
    real_point3d entry;
    real_point3d exit;
    real_vector3d launch_dir;
    float entry_radius;
    float travel_time;
};

static s_bot_portal_link g_portal_links[BOT_MAX_PORTAL_LINKS];
static int g_portal_link_count = 0;

struct s_bot_portal_edge { short a, b; };
static s_bot_portal_edge g_portal_edges[BOT_MAX_PORTAL_LINKS];
static int g_portal_edge_count = 0;
static long g_portals_scenario = -1;
static bool g_portals_injected = false;
static int g_portal_base_specials = 0;

static void portal_add_link(unsigned char kind, long src_obj, const real_point3d &entry, const real_point3d &exit_pt,
    const real_vector3d &dir, float entry_radius, float travel_time)
{
    if (g_portal_link_count >= BOT_MAX_PORTAL_LINKS)
        return;
    // Avoid near-duplicate links between the same entry and exit.
    for (int i = 0; i < g_portal_link_count; i++) {
        const s_bot_portal_link &e = g_portal_links[i];
        if (e.kind == kind && vec_dist_sq(e.entry, entry) < 1.2f * 1.2f && vec_dist_sq(e.exit, exit_pt) < 1.5f * 1.5f)
            return;
    }
    s_bot_portal_link &l = g_portal_links[g_portal_link_count++];
    l.kind = kind;
    l.source_object = src_obj;
    l.entry = entry;
    l.exit = exit_pt;
    l.launch_dir = dir;
    l.entry_radius = entry_radius;
    l.travel_time = travel_time;
}

// Finds a walkable floor near `probe` (dropping from +height_up down by total_drop) that has headroom and is in bounds.
static bool portal_find_floor(const real_point3d &probe, float height_up, float total_drop, real_point3d *out_floor)
{
    real_point3d from = { probe.x, probe.y, probe.z + height_up };
    real_vector3d down = { 0.0f, 0.0f, -total_drop };
    float t = 1.0f, level = 1.0f;
    if (!sv_ray(from, down, &t, &level))
        return false;
    float walk_k = (g_phys.walk_k > 0.3f) ? g_phys.walk_k : k_bot_steep;
    if (level < walk_k)
        return false;
    real_point3d hit = { probe.x, probe.y, from.z + down.k * t };
    real_point3d feet = { hit.x, hit.y, hit.z + 0.06f };
    float stand_h = (g_phys.stand_height > 0.3f) ? g_phys.stand_height : 0.7f;
    real_vector3d up = { 0.0f, 0.0f, stand_h };
    if (sv_ray(feet, up, 0) || bot_out_of_bounds(hit))
        return false;
    *out_floor = hit;
    return true;
}

// Discovers all player-passable teleporter pairs (two-way, sender -> receiver) on matching channels.
static int bot_discover_teleporters(void)
{
    struct s_tp_node {
        long obj_index;
        int mp_type; // 9 two-way, 10 sender, 11 receiver
        int channel;
        real_point3d pos;
        real_point3d spawn_pos;
        real_vector3d forward;
        float radius;
    };
    s_tp_node nodes[64];
    int count = 0;

    s_data_array *objs = tls_object_header_data();
    if (!objs || !objs->data)
        return 0;
    long limit = objs->first_unallocated;
    if (limit > 2048)
        limit = 2048;
    for (long i = 0; i < limit && count < 64; i++) {
        const s_object_header *hdr = (const s_object_header *)((const unsigned char *)objs->data + i * objs->size);
        if (!hdr || hdr->identifier == 0 || !hdr->datum)
            continue;
        const object_datum *obj = (const object_datum *)hdr->datum;
        if (obj->parent_object_index != NONE || obj->multiplayer_data_offset == -1)
            continue;
        const s_multiplayer_object_properties *mp =
            (const s_multiplayer_object_properties *)((const char *)obj + obj->multiplayer_data_offset);
        int t = (int)mp->object_type.get();
        if (t != 9 && t != 10 && t != 11)
            continue;
        if (mp->passability.test(_multiplayer_object_boundary_passability_disallow_players))
            continue;
        long handle = ((long)hdr->identifier << 16) | i;
        s_tp_node &n = nodes[count++];
        n.obj_index = handle;
        n.mp_type = t;
        n.channel = (int)mp->teleporter_channel.get();
        n.pos = obj->position;
        n.spawn_pos = obj->position;
        n.forward.i = 1.0f; n.forward.j = 0.0f; n.forward.k = 0.0f;
        real_vector3d up = { 0.0f, 0.0f, 1.0f };
        multiplayer_get_spawn_object_position_and_facing_vectors(handle, &n.spawn_pos, &n.forward, &up);
        n.radius = clampf(mp->boundary_size > 0.2f ? mp->boundary_size : 0.9f, 0.5f, 2.2f);
    }

    int added = 0;
    for (int a = 0; a < count; a++) {
        if (nodes[a].mp_type != 9 && nodes[a].mp_type != 10)
            continue;
        real_point3d entry_floor;
        if (!portal_find_floor(nodes[a].pos, 1.2f, 3.0f, &entry_floor))
            entry_floor = nodes[a].pos;
        for (int b = 0; b < count; b++) {
            if (b == a || nodes[b].channel != nodes[a].channel)
                continue;
            if (nodes[b].mp_type != 9 && nodes[b].mp_type != 11)
                continue;
            real_point3d exit_floor;
            if (!portal_find_floor(nodes[b].spawn_pos, 1.2f, 3.2f, &exit_floor)) {
                if (!portal_find_floor(nodes[b].pos, 1.2f, 3.2f, &exit_floor))
                    continue;
            }
            if (vec_dist(entry_floor, exit_floor) < 2.0f)
                continue;
            real_vector3d dir = { exit_floor.x - entry_floor.x, exit_floor.y - entry_floor.y, 0.0f };
            float dl = sqrtf(dir.i * dir.i + dir.j * dir.j);
            if (dl > 0.01f) { dir.i /= dl; dir.j /= dl; }
            portal_add_link(_bot_portal_teleporter, nodes[a].obj_index, entry_floor, exit_floor, dir, nodes[a].radius, 0.45f);
            added++;
        }
    }
    return added;
}

// Discovers all grav lifts and man cannons by reading physics_model phantom acceleration volumes on map objects.
static void bot_discover_phantoms(int *out_lifts, int *out_cannons)
{
    int lifts = 0, cannons = 0;
    s_data_array *objs = tls_object_header_data();
    if (!objs || !objs->data) {
        if (out_lifts) *out_lifts = 0;
        if (out_cannons) *out_cannons = 0;
        return;
    }
    float g = (g_phys.read && g_phys.gravity > 0.5f)
        ? g_phys.gravity * ((g_phys.gravity_scale > 0.05f && g_phys.gravity_scale < 5.0f) ? g_phys.gravity_scale : 1.0f)
        : 4.17f;
    float walk_k = (g_phys.walk_k > 0.3f) ? g_phys.walk_k : k_bot_steep;
    const float dt = 1.0f / 30.0f;

    long limit = objs->first_unallocated;
    if (limit > 2048)
        limit = 2048;
    for (long i = 0; i < limit; i++) {
        const s_object_header *hdr = (const s_object_header *)((const unsigned char *)objs->data + i * objs->size);
        if (!hdr || hdr->identifier == 0 || !hdr->datum)
            continue;
        if (hdr->object_type != _object_type_scenery && hdr->object_type != _object_type_crate &&
            hdr->object_type != _object_type_machine && hdr->object_type != _object_type_control &&
            hdr->object_type != _object_type_equipment)
            continue;
        const object_datum *obj = (const object_datum *)hdr->datum;
        if (obj->parent_object_index != NONE || obj->definition_index == NONE)
            continue;
        const s_object_definition *odef = (const s_object_definition *)tag_get('obje', obj->definition_index);
        if (!odef || odef->model.index == NONE)
            continue;
        const s_model_definition *mdef = (const s_model_definition *)tag_get('hlmt', odef->model.index);
        if (!mdef || mdef->physics_model_index == NONE)
            continue;
        const s_physics_model_definition *phmo =
            (const s_physics_model_definition *)tag_get('phmo', mdef->physics_model_index);
        if (!phmo || phmo->phantom_types.count <= 0 || !phmo->phantom_types.address ||
            phmo->phantoms.count <= 0 || !phmo->phantoms.address)
            continue;

        long handle = ((long)hdr->identifier << 16) | i;
        // Get world physics AABB if available, else object bounding sphere.
        real_rectangle3d aabb;
        bool has_aabb = false;
        if (obj->havok_component_index != NONE && g_havok_component_data && g_havok_component_data->data) {
            long cidx = obj->havok_component_index & 0xFFFF;
            if (cidx >= 0 && cidx < g_havok_component_data->first_unallocated) {
                c_havok_component *comp = (c_havok_component *)((char *)g_havok_component_data->data +
                    cidx * g_havok_component_data->size);
                if (comp && comp->get_object_index() == handle)
                    has_aabb = comp->calculate_physics_bounding_box(&aabb);
            }
        }
        if (!has_aabb) {
            float r = clampf(obj->bounding_radius, 0.8f, 12.0f);
            aabb.x0 = obj->position.x - r; aabb.x1 = obj->position.x + r;
            aabb.y0 = obj->position.y - r; aabb.y1 = obj->position.y + r;
            aabb.z0 = obj->position.z - r; aabb.z1 = obj->position.z + r;
        }

        const s_physics_model_phantom *phantoms = (const s_physics_model_phantom *)phmo->phantoms.address;
        const s_physics_model_phantom_type *ptypes = (const s_physics_model_phantom_type *)phmo->phantom_types.address;

        for (long pi = 0; pi < phmo->phantoms.count && pi < 8; pi++) {
            short pt_idx = phantoms[pi].phantom_type_index;
            if (pt_idx < 0 || pt_idx >= phmo->phantom_types.count)
                continue;
            const s_physics_model_phantom_type &pt = ptypes[pt_idx];
            // Must affect living players / bipeds (bit 3 = ignore players, bit 5 = ignore bipeds).
            if ((pt.flags & (1UL << 3)) != 0 || (pt.flags & (1UL << 5)) != 0)
                continue;
            if (fabsf(pt.axial_acceleration) < 1.5f || pt.axial_maximum_velocity < 2.0f)
                continue;

            object_marker marker;
            memset(&marker, 0, sizeof(marker));
            if (pt.marker_name == 0 || pt.marker_name == -1 ||
                !object_get_markers_by_string_id(handle, pt.marker_name, &marker, 1))
            {
                object_get_world_matrix(handle, &marker.matrix);
            }
            real_vector3d ax = marker.matrix.rotation.forward;
            float axl = sqrtf(ax.i * ax.i + ax.j * ax.j + ax.k * ax.k);
            if (axl < 0.01f)
                continue;
            ax.i /= axl; ax.j /= axl; ax.k /= axl;
            if (pt.axial_acceleration < 0.0f) {
                ax.i = -ax.i; ax.j = -ax.j; ax.k = -ax.k;
            }
            float accel = fabsf(pt.axial_acceleration);
            float max_v = fabsf(pt.axial_maximum_velocity);
            bool ignore_grav = (pt.flags & (1UL << 2)) != 0;
            bool instant_lin = (pt.flags & (1UL << 25)) != 0;

            // Find the walkable floor at the base/entry of the phantom volume.
            real_point3d center = {
                (aabb.x0 + aabb.x1) * 0.5f,
                (aabb.y0 + aabb.y1) * 0.5f,
                aabb.z0 + 0.5f
            };
            // For angled man cannons, bias entry slightly toward the back of the AABB along -ax.
            float half_x = (aabb.x1 - aabb.x0) * 0.5f;
            float half_y = (aabb.y1 - aabb.y0) * 0.5f;
            float half_horiz = (half_x > half_y ? half_x : half_y);
            real_point3d entry_probe = center;
            if (ax.k < 0.65f) {
                float back = clampf(half_horiz * 0.45f, 0.2f, 1.5f);
                entry_probe.x -= ax.i * back;
                entry_probe.y -= ax.j * back;
            }
            real_point3d entry_floor;
            bool got_entry = portal_find_floor(entry_probe, 1.4f, 3.2f, &entry_floor);
            if (!got_entry)
                got_entry = portal_find_floor(obj->position, 1.4f, 3.2f, &entry_floor);
            if (!got_entry) {
                // Emitter prop may sit directly on the center: probe a small ring around it.
                for (int k = 0; k < 4 && !got_entry; k++) {
                    float a = (float)k * (k_pi * 0.5f);
                    real_point3d ring = { center.x + cosf(a) * 0.7f, center.y + sinf(a) * 0.7f, center.z };
                    got_entry = portal_find_floor(ring, 1.4f, 3.2f, &entry_floor);
                }
            }
            if (!got_entry)
                continue;

            bool is_vertical_lift = (ax.k > 0.65f);
            if (is_vertical_lift) {
                // Vertical grav lift: trace up along the shaft through the phantom to find the exit height,
                // then scan the upper rim for walkable landing ledges a player steps onto at the top.
                float top_z = aabb.z1;
                float shaft_h = top_z - entry_floor.z;
                if (shaft_h < 1.2f)
                    shaft_h = clampf(max_v * max_v / (2.0f * g), 2.5f, 14.0f);
                real_point3d shaft_start = { entry_floor.x, entry_floor.y, entry_floor.z + 0.5f };
                real_vector3d shaft_up = { ax.i * (shaft_h + 1.5f), ax.j * (shaft_h + 1.5f), ax.k * (shaft_h + 1.5f) };
                float hit_t = 1.0f;
                if (sv_ray(shaft_start, shaft_up, &hit_t))
                    top_z = shaft_start.z + shaft_up.k * hit_t - 0.5f;
                else
                    top_z = shaft_start.z + shaft_up.k;
                if (top_z < entry_floor.z + 1.4f)
                    continue;

                float top_x = entry_floor.x + ax.i * (top_z - entry_floor.z) / (ax.k > 0.2f ? ax.k : 0.2f);
                float top_y = entry_floor.y + ax.j * (top_z - entry_floor.z) / (ax.k > 0.2f ? ax.k : 0.2f);
                float est_time = clampf((top_z - entry_floor.z) / (max_v * 0.7f + 0.5f) + 0.4f, 0.6f, 4.0f);

                // Probe 8 directions around the top rim for distinct reachable upper floors.
                real_point3d exits[4];
                int exit_count = 0;
                static const float k_rim_r[3] = { 1.3f, 2.1f, 3.0f };
                for (int d = 0; d < 8 && exit_count < 4; d++) {
                    float ang = (float)d * (k_two_pi / 8.0f);
                    float dx = cosf(ang), dy = sinf(ang);
                    for (int ri = 0; ri < 3; ri++) {
                        float r = k_rim_r[ri];
                        real_point3d rim_from = { top_x, top_y, top_z };
                        real_vector3d rim_out = { dx * r, dy * r, 0.0f };
                        if (bot_ray_static(rim_from, rim_out, 0))
                            break;
                        real_point3d cand = { top_x + dx * r, top_y + dy * r, top_z };
                        real_point3d land;
                        if (!portal_find_floor(cand, 0.4f, 3.0f, &land))
                            continue;
                        if (land.z < entry_floor.z + 1.4f)
                            continue;
                        bool dup = false;
                        for (int e = 0; e < exit_count; e++) {
                            if (vec_dist_2d(exits[e], land) < 2.2f && fabsf(exits[e].z - land.z) < 1.2f)
                                dup = true;
                        }
                        if (!dup) {
                            exits[exit_count++] = land;
                            real_vector3d ldir = { dx, dy, 0.0f };
                            portal_add_link(_bot_portal_lift, handle, entry_floor, land, ldir,
                                clampf(half_horiz, 0.7f, 1.8f), est_time);
                            lifts++;
                            break;
                        }
                    }
                }
            } else {
                // Angled man cannon / boost pad: integrate exact Halo 3 phantom acceleration + ballistic flight.
                real_point3d p = { entry_floor.x, entry_floor.y, entry_floor.z + 0.55f };
                real_vector3d v = { ax.i * 1.8f, ax.j * 1.8f, 0.0f };
                bool landed = false;
                real_point3d land_pt = entry_floor;
                int ticks_sim = 0;
                for (int step = 0; step < 150; step++) {
                    ticks_sim = step + 1;
                    bool in_box = (p.x >= aabb.x0 - 0.35f && p.x <= aabb.x1 + 0.35f &&
                                   p.y >= aabb.y0 - 0.35f && p.y <= aabb.y1 + 0.35f &&
                                   p.z >= aabb.z0 - 0.35f && p.z <= aabb.z1 + 0.35f);
                    if (in_box) {
                        float sp = v.i * ax.i + v.j * ax.j + v.k * ax.k;
                        float dv = instant_lin ? (max_v - sp) : accel * dt;
                        if (dv > max_v - sp)
                            dv = max_v - sp;
                        if (dv > 0.0f) {
                            v.i += ax.i * dv;
                            v.j += ax.j * dv;
                            v.k += ax.k * dv;
                        }
                        if (!ignore_grav)
                            v.k -= g * dt;
                    } else {
                        v.k -= g * dt;
                    }
                    real_vector3d dp = { v.i * dt, v.j * dt, v.k * dt };
                    float ht = 1.0f, lvl = 1.0f;
                    if (sv_ray(p, dp, &ht, &lvl)) {
                        real_point3d hit = { p.x + dp.i * ht, p.y + dp.j * ht, p.z + dp.k * ht };
                        if (step >= 4 && lvl >= walk_k && !bot_out_of_bounds(hit) &&
                            vec_dist_2d(hit, entry_floor) > 2.2f)
                        {
                            land_pt = hit;
                            landed = true;
                            break;
                        }
                        // Hit a steep wall mid-flight: stop if already descending, otherwise nudge past lip.
                        if (v.k < 0.0f && step > 10)
                            break;
                        p = hit;
                        p.z += 0.2f;
                        v.i *= 0.3f;
                        v.j *= 0.3f;
                    } else {
                        p.x += dp.i;
                        p.y += dp.j;
                        p.z += dp.k;
                        if (bot_out_of_bounds(p))
                            break;
                    }
                }
                if (landed) {
                    real_point3d clean_land;
                    if (portal_find_floor(land_pt, 0.5f, 1.5f, &clean_land))
                        land_pt = clean_land;
                    real_vector3d hdir = { ax.i, ax.j, 0.0f };
                    float hl = sqrtf(hdir.i * hdir.i + hdir.j * hdir.j);
                    if (hl > 0.01f) { hdir.i /= hl; hdir.j /= hl; }
                    portal_add_link(_bot_portal_cannon, handle, entry_floor, land_pt, hdir,
                        clampf(half_horiz, 0.8f, 2.0f), (float)ticks_sim * dt);
                    cannons++;
                }
            }
        }
    }
    if (out_lifts) *out_lifts = lifts;
    if (out_cannons) *out_cannons = cannons;
}

static void bot_discover_portals(long now_tick)
{
    g_portal_link_count = 0;
    int tele = bot_discover_teleporters();
    int lifts = 0, cannons = 0;
    bot_discover_phantoms(&lifts, &cannons);
    if (bot_tele_on() || bot_log_enabled()) {
        char line[160];
        csnzprintf(line, sizeof(line), "botsim PT t=%ld tele=%d lift=%d cannon=%d total=%d\n",
            now_tick, tele, lifts, cannons, g_portal_link_count);
        if (bot_tele_on())
            bot_tele_out(line);
        else
            bot_log(line);
    }
}

// Finds the closest live waypoint within horizontal radius `max_r` and vertical band `max_dz`.
static int portal_snap_waypoint(const real_point3d &pos, float max_r, float max_dz)
{
    int best = -1;
    float best_d2 = max_r * max_r;
    for (int i = 0; i < g_nav.count; i++) {
        const s_bot_waypoint &wp = g_nav.nodes[i];
        if (wp.kind == 5 || wp.neighbor_count == 0)
            continue;
        float dz = fabsf(wp.pos.z - pos.z);
        if (dz > max_dz)
            continue;
        float dx = wp.pos.x - pos.x, dy = wp.pos.y - pos.y;
        float d2 = dx * dx + dy * dy + dz * dz * 1.5f;
        if (d2 < best_d2) {
            best_d2 = d2;
            best = i;
        }
    }
    return best;
}

// Once per match (after the shipped map loads or live survey finishes), discovers all teleporters, grav lifts,
// and man cannons and injects them as runtime graph edges + special links. Never baked or saved to map files,
// so Forge and stock maps get live, accurate links in <2 ms.
static void bot_portals_tick(long now_tick)
{
    // (Every time the graph is made again, each match: it comes back from the map file without them.)
    if (g_portals_scenario != g_nav.built_for_scenario || !g_nav.portals_seen) {
        g_portals_scenario = g_nav.built_for_scenario;
        g_nav.portals_seen = true;
        g_portals_injected = false;
        g_portal_link_count = 0;
        g_portal_edge_count = 0;
        g_portal_base_specials = 0;
    }
    if (g_portals_injected || !g_nav.flood_done || g_nav.count < 8 || now_tick < 15)
        return;
    g_portals_injected = true;
    g_portal_base_specials = g_nav_special_count;
    bot_discover_portals(now_tick);

    int linked = 0;
    for (int i = 0; i < g_portal_link_count; i++) {
        const s_bot_portal_link &pl = g_portal_links[i];
        int from_wp = portal_snap_waypoint(pl.entry, 6.0f, 2.2f);
        int to_wp = portal_snap_waypoint(pl.exit, 6.0f, 2.2f);
        if (from_wp < 0 || to_wp < 0 || from_wp == to_wp)
            continue;
        if (nav_special_find(from_wp, to_wp))
            continue;
        if (g_nav_special_count >= BOT_MAX_SPECIAL)
            break;
        if (!bot_map_has_link(g_nav.nodes[from_wp], to_wp)) {
            if (g_nav.nodes[from_wp].neighbor_count >= BOT_MAX_NEIGHBORS)
                continue;
            nav_add_edge(from_wp, to_wp);
            if (g_portal_edge_count < BOT_MAX_PORTAL_LINKS) {
                g_portal_edges[g_portal_edge_count].a = (short)from_wp;
                g_portal_edges[g_portal_edge_count].b = (short)to_wp;
                g_portal_edge_count++;
            }
        }
        s_nav_special &sp = g_nav_special[g_nav_special_count++];
        memset(&sp, 0, sizeof(sp));
        sp.from = (short)from_wp;
        sp.to = (short)to_wp;
        sp.kind = (pl.kind == _bot_portal_teleporter) ? _nav_special_teleporter
                : (pl.kind == _bot_portal_lift)       ? _nav_special_lift
                                                      : _nav_special_cannon;
        sp.takeoff = pl.entry;
        sp.land = pl.exit;
        linked++;
    }
    if ((bot_tele_on() || bot_log_enabled()) && g_portal_link_count > 0) {
        char line[140];
        csnzprintf(line, sizeof(line), "botsim PTL t=%ld discovered=%d linked=%d\n", now_tick, g_portal_link_count, linked);
        if (bot_tele_on())
            bot_tele_out(line);
        else
            bot_log(line);
    }
}

// Removes runtime-injected portal edges and reports the static special-link count before saving map memory.
static void bot_portals_strip(s_bot_waypoint *out, int count, long *out_special_count)
{
    for (int i = 0; i < g_portal_edge_count; i++) {
        int a = g_portal_edges[i].a, b = g_portal_edges[i].b;
        if (a < 0 || a >= count)
            continue;
        s_bot_waypoint &wp = out[a];
        for (int k = wp.neighbor_count - 1; k >= 0; k--) {
            if (wp.neighbors[k] == b)
                wp.neighbors[k] = wp.neighbors[--wp.neighbor_count];
        }
    }
    if (out_special_count && g_portals_injected && g_portal_base_specials <= *out_special_count)
        *out_special_count = g_portal_base_specials;
}

// Fast travel cost for teleporters, lifts, and man cannons in A*: proportional to traversal time, not 3D distance.
static float bot_portal_edge_cost(int from_wp, int to_wp, float default_cost)
{
    if (!g_portals_injected || g_portal_base_specials >= g_nav_special_count)
        return default_cost;
    for (int i = g_portal_base_specials; i < g_nav_special_count; i++) {
        if (g_nav_special[i].from == from_wp && g_nav_special[i].to == to_wp) {
            if (g_nav_special[i].kind == _nav_special_teleporter)
                return 2.2f;
            if (g_nav_special[i].kind == _nav_special_lift)
                return 4.5f;
            if (g_nav_special[i].kind == _nav_special_cannon)
                return 5.0f;
        }
    }
    return default_cost;
}
