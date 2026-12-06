// Vehicles: how the bots find them, get in, drive, man the guns, ride along and get out again.
// (Part of mp_bots.cpp, which includes this file. It is not compiled on its own.)
//
// What comes from the campaign's AI and what does not. The campaign drives over pathfinding data that multiplayer
// maps do not have, with figures from character tags they do not have either, and through an "actor", which a
// player's body is not. So its code cannot be called from here. What the bots use is its rules:
//   - which seat: a gun to man before a wheel when there is a driver for it, a wheel before a ride; nobody climbs
//     onto something that is moving or lying on its roof (ai_vehicle_enterable)
//   - how to drive: steer for a point ahead along the route, slow down for the corner that is coming and for the
//     end of the route, back up and swing round when the way to go is behind (the three-point turn), and in
//     vehicles that can slide sideways, slide rather than turn (actor_moving_vehicle_directional_ground and
//     _nondirectional_ground)
//   - when to get out: on its roof, nobody driving, nothing left to do in it, or the job is one for someone on foot
// The route comes from the bots' own map of the level. Each link of it is tested once for whether a vehicle fits
// along it (ground all the way, no step, not too steep, room either side), for narrow vehicles and for wide ones.
// A bot's input is a player's: the stick, where the camera looks, the trigger, the brake, the action button.

// (Needs objects/object_placement.h, units/unit_definitions.h, units/unit_seat.h, units/unit_seat_source.h and
// units/vehicles.h, which mp_bots.cpp includes at its top.)

enum {
    _veh_seat_driver = 1,
    _veh_seat_gunner = 2,
    _veh_seat_passenger = 3,
    _veh_seat_boarding = 4, // the place an enemy clings to while hijacking
};

// Why a bot got out (the "vleave" line of the simulation log).
enum {
    _veh_leave_flipped = 1,
    _veh_leave_no_driver = 2,
    _veh_leave_on_foot_job = 3, // the flag to pick up, the hill to stand in
    _veh_leave_stuck = 4,
    _veh_leave_end_of_road = 5, // as near as a vehicle gets: the rest is on foot
    _veh_leave_fight = 6,       // nothing to fight with from this seat and an enemy close
    _veh_leave_no_way = 7,      // parked where nothing can be driven to
    _veh_leave_wreck = 8,       // what it is sitting on is a wreck (it boarded it and saw to that)
};

#define BOT_MAX_VEHICLES 24
#define BOT_MAX_SEATS 16

struct s_bot_seat {
    long unit_index;   // what the seat is on: the vehicle itself, or a turret fixed to it
    short seat_index;
    unsigned char role;
    long occupant;     // the unit sitting in it, or NONE
    int occupant_side; // -1 nobody, -2 someone who is not a player
};

struct s_bot_vehicle {
    long index;
    int type;          // e_vehicle_type
    int cls;           // 2: needs a wide way. 1: gets along a narrow one
    int drive;         // how the stick moves it: 1 forward and back, turning toward where the camera looks while it
                       // rolls (Warthog, Mongoose, Chopper). 2 forward and back, turning on the spot (Wraith).
                       // 3 any way, relative to the camera (Scorpion, Ghost)
    real_point3d pos;
    real_vector3d vel, fwd;
    float up_k;        // 1 upright, below 0 on its roof
    float speed, radius;
    bool flipped;
    int seat_count;
    s_bot_seat seats[BOT_MAX_SEATS];
    int side;          // of whoever is in it; -1 empty
    long driver;       // the unit at the controls, or NONE
    int node;          // the waypoint it is nearest to
};

static s_bot_vehicle g_vehicles[BOT_MAX_VEHICLES];
static int g_vehicle_count;
static long g_vehicle_tick = -100000;

// Flying is not taught yet: bots leave the Banshee and the Hornet alone.
static const bool k_bot_vehicles_fly = false;

static bool veh_type_slides(int type)
{
    // The stick moves these relative to where the camera looks, as on foot (Scorpion, Ghost, Wraith). The others
    // (Warthog, Mongoose, Chopper) go forward or back and turn toward where the camera looks.
    return type == _vehicle_type_human_tank || type == _vehicle_type_alien_scout || type == _vehicle_type_mantis;
}

static bool veh_type_flies(int type)
{
    return type == _vehicle_type_alien_fighter || type == _vehicle_type_vtol;
}

static bool veh_type_driver_armed(int type)
{
    return type == _vehicle_type_human_tank || type == _vehicle_type_alien_scout || type == _vehicle_type_mantis ||
        type == _vehicle_type_chopper || veh_type_flies(type);
}

// Guns fixed to the hull: they point where the vehicle points, which follows the camera with a delay.
static bool veh_type_hull_guns(int type)
{
    return type == _vehicle_type_alien_scout || type == _vehicle_type_chopper || type == _vehicle_type_alien_fighter;
}

static const s_bot_vehicle *veh_find(long index)
{
    for (int i = 0; i < g_vehicle_count; i++) {
        if (g_vehicles[i].index == index)
            return &g_vehicles[i];
    }
    return 0;
}

static const s_bot_seat *veh_seat_of(const s_bot_vehicle &v, long seat_unit, short seat_index)
{
    for (int i = 0; i < v.seat_count; i++) {
        if (v.seats[i].unit_index == seat_unit && v.seats[i].seat_index == seat_index)
            return &v.seats[i];
    }
    return 0;
}

// ---- Which links of the map a vehicle can be driven along ----
// 0 not looked at yet, 1 no, 2 narrow vehicles only, 3 those and wide ones, 4 any.
struct s_veh_link {
    short to;
    unsigned char cls;
};
static s_veh_link g_veh_links[BOT_MAX_WAYPOINTS][BOT_MAX_NEIGHBORS];
static long g_veh_links_scenario;
static int g_veh_links_count;  // the map's waypoint count when the links were last all looked at
static int g_veh_cursor;
static bool g_veh_ready;       // every link has been looked at once

// The ground and the room between two waypoints (the same in both directions).
static unsigned char veh_link_room(const real_point3d &A, const real_point3d &B)
{
    float dx = B.x - A.x, dy = B.y - A.y, dz = B.z - A.z;
    float d2 = sqrtf(dx * dx + dy * dy);
    if (d2 < 0.2f)
        return (fabsf(dz) < 0.3f) ? 3 : 1;
    if (d2 > 7.0f)
        return 1;
    // Ground all the way, level enough to drive on, and no step in it.
    // (Looked at every half a world unit or so: a kerb or the lip of a platform is a step a slope is not, and a
    // vehicle driven off one lands on its side.)
    int parts = (int)(d2 / 0.6f) + 1;
    if (parts < 4)
        parts = 4;
    if (parts > 10)
        parts = 10;
    float part = d2 / (float)parts;
    float prev_z = A.z;
    for (int i = 1; i < parts; i++) {
        float f = (float)i / (float)parts;
        real_point3d p = { A.x + dx * f, A.y + dy * f, A.z + dz * f + 1.0f };
        real_vector3d down = { 0.0f, 0.0f, -2.4f };
        float t = 1.0f, level = 1.0f;
        if (!bot_ray_static(p, down, &t, &level))
            return 1;
        float gz = p.z - 2.4f * t;
        // (Ground a vehicle rolls over on: anything steeper than about 28 degrees, across the way as much as along it.)
        if (level < 0.88f || fabsf(gz - prev_z) > 0.22f + part * 0.55f)
            return 1;
        prev_z = gz;
    }
    if (fabsf(B.z - prev_z) > 0.22f + part * 0.55f)
        return 1;
    // Nothing low overhead.
    {
        real_point3d mid = { A.x + dx * 0.5f, A.y + dy * 0.5f, A.z + dz * 0.5f + 0.5f };
        real_vector3d up = { 0.0f, 0.0f, 1.2f };
        if (bot_ray_static(mid, up, 0))
            return 1;
    }
    // Inside the map for a vehicle (some of a map's unseen barriers hold back vehicles and not people).
    if (bot_line_out_of_bounds(A, B, true))
        return 1;
    // Room either side: for something wide, and failing that for something narrow.
    float px = -dy / d2, py = dx / d2;
    for (int pass = 0; pass < 3; pass++) {
        float half = (pass == 0) ? 1.75f : (pass == 1) ? 1.15f : 0.62f;
        bool clear = true;
        for (int side = -1; side <= 1 && clear; side += 2) {
            float ox = px * half * (float)side, oy = py * half * (float)side;
            real_vector3d across = { ox, oy, 0.0f };
            real_vector3d along = { dx, dy, dz };
            real_point3d a = { A.x, A.y, A.z + 0.6f };
            real_point3d b = { B.x, B.y, B.z + 0.6f };
            real_point3d a_side = { A.x + ox, A.y + oy, A.z + 0.6f };
            if (bot_ray_static(a, across, 0) || bot_ray_static(b, across, 0) || bot_ray_static(a_side, along, 0)) {
                clear = false;
                break;
            }
            // (and ground under that side, not the edge of a drop)
            real_point3d over = { A.x + dx * 0.5f + ox, A.y + dy * 0.5f + oy, A.z + dz * 0.5f + 1.0f };
            real_vector3d down = { 0.0f, 0.0f, -2.6f };
            if (!bot_ray_static(over, down, 0))
                clear = false;
        }
        if (clear)
            return (unsigned char)(4 - pass);
    }
    return 1;
}

// One way along a link: the room, and whether the climb or the drop that way can be driven.
static unsigned char veh_link_one_way(const real_point3d &A, const real_point3d &B, unsigned char room)
{
    if (room <= 1)
        return room;
    float dx = B.x - A.x, dy = B.y - A.y, dz = B.z - A.z;
    float d2 = sqrtf(dx * dx + dy * dy);
    if (dz > d2 * 0.5f + 0.15f)
        return 1; // too steep to climb
    if (dz < -(d2 * 0.6f + 0.3f))
        return 1; // a drop
    return room;
}

// Looks at a few links a tick until all have been looked at, and afterwards at those that change (the map is still
// learned while it is played). Nothing is looked at on a map with no vehicles on it.
static void veh_graph_tick(long now_tick)
{
    (void)now_tick;
    if (g_veh_links_scenario != g_nav.built_for_scenario || g_nav.count < g_veh_links_count) {
        memset(g_veh_links, 0, sizeof(g_veh_links));
        g_veh_links_scenario = g_nav.built_for_scenario;
        g_veh_links_count = 0;
        g_veh_cursor = 0;
        g_veh_ready = false;
    }
    if (g_vehicle_count == 0 || !g_nav.flood_done || g_nav.count <= 0)
        return;
    long rays_before = g_static_rays;
    long budget = g_veh_ready ? 150 : 1200;
    int looked = 0;
    while (g_static_rays - rays_before < budget && looked < 400) {
        if (g_veh_cursor >= g_nav.count) {
            g_veh_cursor = 0;
            g_veh_links_count = g_nav.count;
            if (!g_veh_ready && bot_tele_on()) {
                int any = 0, narrow = 0, none = 0;
                for (int i = 0; i < g_nav.count; i++) {
                    for (int k = 0; k < g_nav.nodes[i].neighbor_count; k++) {
                        unsigned char c = g_veh_links[i][k].cls;
                        if (c >= 3) any++; else if (c == 2) narrow++; else none++;
                    }
                }
                char line[160];
                csnzprintf(line, sizeof(line), "botsim VG t=%ld nodes=%d wide=%d narrow=%d none=%d\n", now_tick,
                    g_nav.count, any, narrow, none);
                bot_tele_out(line);
            }
            g_veh_ready = true;
            break;
        }
        int a = g_veh_cursor++;
        looked++;
        const s_bot_waypoint &wa = g_nav.nodes[a];
        for (int k = 0; k < wa.neighbor_count && k < BOT_MAX_NEIGHBORS; k++) {
            int b = wa.neighbors[k];
            s_veh_link &l = g_veh_links[a][k];
            if (l.cls != 0 && l.to == (short)b)
                continue;
            l.to = (short)b;
            if (b < 0 || b >= g_nav.count) {
                l.cls = 1;
                continue;
            }
            const s_bot_waypoint &wb = g_nav.nodes[b];
            unsigned char room = veh_link_room(wa.pos, wb.pos);
            l.cls = veh_link_one_way(wa.pos, wb.pos, room);
            // The same ground serves the link back.
            for (int j = 0; j < wb.neighbor_count && j < BOT_MAX_NEIGHBORS; j++) {
                if (wb.neighbors[j] == a) {
                    g_veh_links[b][j].to = (short)a;
                    g_veh_links[b][j].cls = veh_link_one_way(wb.pos, wa.pos, room);
                }
            }
        }
    }
}

// Can something of this width be driven in a straight line from where it is to `to`? (Ground all the way that it
// will not roll over on, no step, and room either side.) A vehicle is steered for a point well ahead on its route
// when the ground between is open, not from one waypoint to the next.
static bool veh_straight_ok(const real_point3d &from, const real_point3d &to, int cls)
{
    float dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
    float d2 = sqrtf(dx * dx + dy * dy);
    if (d2 < 0.5f)
        return true;
    if (d2 > 26.0f || fabsf(dz) > d2 * 0.5f + 0.8f)
        return false;
    int steps = (int)(d2 / 1.0f) + 1;
    if (steps > 26)
        steps = 26;
    float seg = d2 / (float)steps;
    float ground[28];
    float prev_z = from.z;
    for (int i = 0; i <= steps; i++) {
        float f = (float)i / (float)steps;
        real_point3d p = { from.x + dx * f, from.y + dy * f, prev_z + 1.3f };
        real_vector3d down = { 0.0f, 0.0f, -3.4f };
        float t = 1.0f, level = 1.0f;
        if (!bot_ray_static(p, down, &t, &level))
            return false;
        float gz = p.z - 3.4f * t;
        if (i > 0 && (level < 0.88f || fabsf(gz - prev_z) > 0.22f + seg * 0.55f))
            return false;
        ground[i] = gz;
        prev_z = gz;
        real_point3d at = { p.x, p.y, gz };
        if (bot_out_of_bounds(at, true))
            return false;
    }
    if (fabsf(ground[steps] - to.z) > 1.0f)
        return false; // (that is another floor)
    float half = (cls >= 3) ? 1.75f : (cls >= 2) ? 1.15f : 0.62f;
    float px = -dy / d2 * half, py = dx / d2 * half;
    for (int i = 0; i < steps; i++) {
        float f0 = (float)i / (float)steps;
        real_vector3d along = { dx / (float)steps, dy / (float)steps, ground[i + 1] - ground[i] };
        for (int side = -1; side <= 1; side += 2) {
            real_point3d a = { from.x + dx * f0 + px * (float)side, from.y + dy * f0 + py * (float)side, ground[i] + 0.7f };
            if (bot_ray_static(a, along, 0))
                return false;
        }
    }
    return true;
}

static bool veh_link_ok(int a, int k, int cls)
{
    const s_veh_link &l = g_veh_links[a][k];
    return l.to == g_nav.nodes[a].neighbors[k] && l.cls >= (cls >= 3 ? 4 : cls >= 2 ? 3 : 2);
}

// Can something of this width be driven anywhere from this waypoint?
static bool veh_node_drivable(int node, int cls)
{
    if (node < 0 || node >= g_nav.count)
        return false;
    for (int k = 0; k < g_nav.nodes[node].neighbor_count; k++) {
        if (veh_link_ok(node, k, cls))
            return true;
    }
    return false;
}

// The nearest waypoint a vehicle of this width can be driven away from: where its route starts. (The nearest
// waypoint of all may be one only someone on foot can use, with no way on for a vehicle.)
static int veh_nearest_drivable(const real_point3d &pos, int cls)
{
    int best = -1;
    float best_d = 12.0f * 12.0f;
    for (int i = 0; i < g_nav.count; i++) {
        const s_bot_waypoint &wp = g_nav.nodes[i];
        if (wp.kind == 5)
            continue;
        float dz = wp.pos.z - pos.z;
        if (dz > 2.5f || dz < -2.5f)
            continue;
        float dx = wp.pos.x - pos.x, dy = wp.pos.y - pos.y;
        float d = dx * dx + dy * dy + dz * dz * 4.0f;
        if (d < best_d && veh_node_drivable(i, cls)) {
            best_d = d;
            best = i;
        }
    }
    return best;
}

// Waypoints a vehicle got stuck driving for: left out of every vehicle's route for half a minute, so the next one
// worked out goes another way instead of into the same rock.
struct s_veh_block {
    short node;
    long until_tick;
    long observer;
};
static s_veh_block g_veh_blocks[12];
static int g_veh_block_next;

static void veh_block_node(int node, long now_tick, long observer)
{
    s_veh_block &b = g_veh_blocks[g_veh_block_next++ % 12];
    b.node = (short)node;
    b.until_tick = now_tick + 900;
    b.observer = observer;
}

static bool veh_node_blocked(int node, long now_tick, long observer)
{
    for (int i = 0; i < 12; i++) {
        const s_veh_block &b = g_veh_blocks[i];
        if ((observer == NONE || b.observer == observer) && b.until_tick != 0 && b.node == node && now_tick < b.until_tick && b.until_tick - now_tick <= 900)
            return true;
    }
    return false;
}

// The way to drive from one waypoint to another: writes the waypoints to pass, in order (not the one it starts
// from), and returns how many. When the goal cannot be driven to, the way ends at the nearest place to it that can
// (*complete is then false): from there it is on foot.
static int veh_route(int start, int goal, int cls, short *out, int max_out, bool *complete, long now_tick = 0, long observer = NONE)
{
    *complete = false;
    if (start < 0 || goal < 0 || start >= g_nav.count || goal >= g_nav.count)
        return 0;
    static float dist[BOT_MAX_WAYPOINTS];
    static short parent[BOT_MAX_WAYPOINTS];
    struct s_entry { float d; short node; };
    static s_entry heap[BOT_MAX_WAYPOINTS * BOT_MAX_NEIGHBORS + 1];
    static short path[BOT_MAX_WAYPOINTS];
    int heap_count = 0;
    for (int i = 0; i < g_nav.count; i++) {
        dist[i] = 1e30f;
        parent[i] = -1;
    }
    dist[start] = 0.0f;
    heap[heap_count].d = 0.0f;
    heap[heap_count++].node = (short)start;
    const real_point3d &goal_pos = g_nav.nodes[goal].pos;
    int nearest = start;
    float nearest_d = vec_dist(g_nav.nodes[start].pos, goal_pos);
    bool found = (start == goal);
    while (heap_count > 0 && !found) {
        s_entry top = heap[0];
        s_entry last = heap[--heap_count];
        int at = 0;
        for (;;) {
            int child = at * 2 + 1;
            if (child >= heap_count)
                break;
            if (child + 1 < heap_count && heap[child + 1].d < heap[child].d)
                child++;
            if (last.d <= heap[child].d)
                break;
            heap[at] = heap[child];
            at = child;
        }
        heap[at] = last;
        int cur = top.node;
        if (top.d > dist[cur])
            continue;
        if (cur == goal) {
            found = true;
            break;
        }
        float to_goal = vec_dist(g_nav.nodes[cur].pos, goal_pos);
        if (to_goal < nearest_d) {
            nearest_d = to_goal;
            nearest = cur;
        }
        const s_bot_waypoint &wp = g_nav.nodes[cur];
        for (int k = 0; k < wp.neighbor_count; k++) {
            if (!veh_link_ok(cur, k, cls))
                continue;
            int nb = wp.neighbors[k];
            if (now_tick != 0 && nb != goal && veh_node_blocked(nb, now_tick, observer))
                continue;
            float step = vec_dist(wp.pos, g_nav.nodes[nb].pos);
            float nd = top.d + step;
            if (nd < dist[nb]) {
                dist[nb] = nd;
                parent[nb] = (short)cur;
                int pos = heap_count++;
                while (pos > 0) {
                    int up = (pos - 1) / 2;
                    if (heap[up].d <= nd)
                        break;
                    heap[pos] = heap[up];
                    pos = up;
                }
                heap[pos].d = nd;
                heap[pos].node = (short)nb;
            }
        }
    }
    int end = found ? goal : nearest;
    *complete = found;
    int n = 0;
    for (int at = end; at != start && at >= 0 && n < BOT_MAX_WAYPOINTS; at = parent[at])
        path[n++] = (short)at;
    int count = 0;
    for (int i = n - 1; i >= 0 && count < max_out; i--)
        out[count++] = path[i];
    return count;
}

// ---- What is on the map ----
static void veh_scan(long now_tick)
{
    if (now_tick >= g_vehicle_tick && now_tick - g_vehicle_tick < 6)
        return;
    g_vehicle_tick = now_tick;
    // (Which waypoint each one is at is kept from the last look while it has not moved.)
    static s_bot_vehicle before[BOT_MAX_VEHICLES];
    int before_count = g_vehicle_count;
    memcpy(before, g_vehicles, sizeof(before));
    g_vehicle_count = 0;
    s_data_array *objs = tls_object_header_data();
    if (!objs || !objs->data)
        return;
    long limit = objs->first_unallocated;
    if (limit > 2048)
        limit = 2048;
    for (long i = 0; i < limit && g_vehicle_count < BOT_MAX_VEHICLES; i++) {
        const s_object_header *hdr = (const s_object_header *)((const unsigned char *)objs->data + i * objs->size);
        if (!hdr || hdr->identifier == 0 || !hdr->datum || hdr->object_type != _object_type_vehicle)
            continue;
        const unit_datum *u = (const unit_datum *)hdr->datum;
        if (u->object.parent_object_index != NONE)
            continue; // a part of another vehicle: found through that one's seats
        if ((u->object.damage_flags & 4) != 0)
            continue; // wrecked
        long handle = ((long)(unsigned short)hdr->identifier << 16) | (i & 0xFFFF);
        s_bot_vehicle &v = g_vehicles[g_vehicle_count];
        memset(&v, 0, sizeof(v));
        v.index = handle;
        v.type = (int)vehicle_get_type(handle);
        v.pos = u->object.position;
        v.vel = u->object.linear_velocity;
        v.fwd = u->object.forward;
        v.up_k = u->object.up.k;
        v.speed = sqrtf(v.vel.i * v.vel.i + v.vel.j * v.vel.j);
        v.radius = u->object.bounding_radius;
        // On its side or its roof, and going nowhere. (Not the game's vehicle_is_flipped: that is true of anything
        // leaning past an angle a hillside reaches, wheels on the ground and driving.)
        v.flipped = (v.up_k < 0.3f && v.speed < 2.5f);
        // (Bounding sizes: Mongoose 0.8, Banshee 1.4, Warthog 1.5, Wraith 1.9.)
        // Width: 1 narrow (Mongoose, Ghost), 2 wide (Warthog), 3 very wide (Wraith, Scorpion).
        v.cls = (v.radius >= 1.7f || v.type == _vehicle_type_human_tank) ? 3 : (v.radius >= 1.3f ? 2 : 1);
        v.drive = 1;
        if (v.type == _vehicle_type_human_tank || v.type == _vehicle_type_mantis) {
            v.drive = 3;
        } else if (v.type == _vehicle_type_alien_scout) {
            const vehicle_definition *vd = (const vehicle_definition *)tag_get(0, u->object.definition_index);
            const vehicle_type_alien_scout_handling *h =
                vd ? (const vehicle_type_alien_scout_handling *)vd->alien_scout.address : 0;
            v.drive = (h && h->control_type == 4) ? 2 : 3;
        }
        v.side = -1;
        v.driver = NONE;
        v.node = -1;
        unit_seat_source src[BOT_MAX_SEATS];
        short n = 0;
        unit_get_all_seats_internal(handle, src, &n, BOT_MAX_SEATS, 0);
        for (short k = 0; k < n; k++) {
            const unit_seat *def = src[k].definition;
            if (!def)
                continue;
            s_bot_seat &s = v.seats[v.seat_count++];
            s.unit_index = src[k].unit_index;
            s.seat_index = src[k].seat_index;
            s.role = (unsigned char)((def->flags & (1ul << 11)) ? _veh_seat_boarding
                : (def->flags & (1ul << 2)) ? _veh_seat_driver
                : (def->flags & (1ul << 3)) ? _veh_seat_gunner : _veh_seat_passenger);
            s.occupant = unit_seat_get_occupant(s.unit_index, s.seat_index);
            s.occupant_side = -1;
            if (s.occupant != NONE) {
                s.occupant_side = -2;
                for (int p = 0; p < 16; p++) {
                    if (g_obj_players[p].present && g_obj_players[p].unit == s.occupant)
                        s.occupant_side = g_obj_players[p].side;
                }
                if (v.side == -1 || s.occupant_side >= 0)
                    v.side = s.occupant_side;
                if (s.role == _veh_seat_driver)
                    v.driver = s.occupant;
            }
        }
        if (v.seat_count == 0)
            continue;
        for (int b = 0; b < before_count; b++) {
            if (before[b].index == handle && before[b].node >= 0 && before[b].node < g_nav.count &&
                vec_dist_sq(before[b].pos, v.pos) < 0.25f)
            {
                v.node = before[b].node;
            }
        }
        if (v.node < 0 && g_nav.count > 0)
            v.node = nav_find_nearest(v.pos);
        if (bot_tele_on()) {
            // Once for each kind of vehicle: what it is.
            static long logged[24];
            static int logged_count;
            bool seen = false;
            for (int q = 0; q < logged_count && !seen; q++)
                seen = (logged[q] == u->object.definition_index);
            if (!seen && logged_count < 24) {
                logged[logged_count++] = u->object.definition_index;
                char roles[BOT_MAX_SEATS + 1];
                for (int q = 0; q < v.seat_count; q++)
                    roles[q] = (char)('0' + v.seats[q].role);
                roles[v.seat_count] = 0;
                char line[200];
                csnzprintf(line, sizeof(line), "botsim V def=%ld type=%d r=%d cls=%d drive=%d seats=%s x=%d y=%d z=%d\n",
                    u->object.definition_index & 0xFFFF, v.type, (int)(v.radius * 100.0f), v.cls, v.drive, roles,
                    (int)(v.pos.x * 100.0f), (int)(v.pos.y * 100.0f), (int)(v.pos.z * 100.0f));
                bot_tele_out(line);
            }
        }
        g_vehicle_count++;
    }
}

// ---- On foot: which one to walk to ----
// What a seat is worth walking for, in world units of walk (about 4.5 a unit of worth).
static float veh_driver_worth(const s_bot_vehicle &v)
{
    switch (v.type) {
    case _vehicle_type_human_tank: return 9.0f;
    case _vehicle_type_alien_scout:
    case _vehicle_type_mantis: return (v.cls >= 2) ? 8.0f : 6.5f; // Wraith, Ghost
    case _vehicle_type_chopper: return 6.5f;
    case _vehicle_type_human_jeep: return (v.cls >= 2) ? 4.5f : 3.0f; // Warthog, Mongoose
    case _vehicle_type_alien_fighter:
    case _vehicle_type_vtol: return k_bot_vehicles_fly ? 7.0f : 0.0f;
    default: return 0.0f;
    }
}

// Is a teammate already walking to that seat? / to the wheel of that vehicle?
static bool veh_seat_spoken_for(int abs, long seat_unit, short seat_index)
{
    for (int b = 0; b < 16; b++) {
        if (b == abs || !g_obj_players[b].present || !g_obj_players[b].alive ||
            g_obj_players[b].side != g_obj_players[abs].side)
        {
            continue;
        }
        if (g_brains[b].veh_want != NONE && g_brains[b].veh_seat_unit == seat_unit && g_brains[b].veh_seat == seat_index)
            return true;
    }
    return false;
}

static bool veh_driver_coming(int abs, const s_bot_vehicle &v)
{
    if (v.driver != NONE)
        return true;
    for (int b = 0; b < 16; b++) {
        if (b == abs || !g_obj_players[b].present || !g_obj_players[b].alive ||
            g_obj_players[b].side != g_obj_players[abs].side)
        {
            continue;
        }
        if (g_brains[b].veh_want == v.index && g_brains[b].veh_role == _veh_seat_driver)
            return true;
    }
    return false;
}

// A vehicle someone got out of because it would not move, and where: left alone by everyone while it is still there.
struct s_veh_wedged {
    long index;
    real_point3d pos;
    long until_tick;
};
static s_veh_wedged g_veh_wedged[8];
static int g_veh_wedged_next;

static void veh_mark_wedged(long index, const real_point3d &pos, long now_tick)
{
    s_veh_wedged &w = g_veh_wedged[g_veh_wedged_next++ % 8];
    w.index = index;
    w.pos = pos;
    w.until_tick = now_tick + 3600;
}

static bool veh_is_wedged(const s_bot_vehicle &v, long now_tick)
{
    for (int i = 0; i < 8; i++) {
        if (g_veh_wedged[i].index == v.index && now_tick < g_veh_wedged[i].until_tick && g_veh_wedged[i].until_tick != 0 &&
            now_tick > g_veh_wedged[i].until_tick - 3700 && vec_dist_sq(g_veh_wedged[i].pos, v.pos) < 9.0f)
        {
            return true;
        }
    }
    return false;
}

// Is this vehicle somewhere a player can get to? Worked out once for each place it stops at.
struct s_veh_bounds {
    long index;
    real_point3d pos;
    bool in_bounds;
};
static s_veh_bounds g_veh_bounds[BOT_MAX_VEHICLES];
static int g_veh_bounds_next;

static bool veh_in_bounds(const s_bot_vehicle &v)
{
    for (int i = 0; i < BOT_MAX_VEHICLES; i++) {
        if (g_veh_bounds[i].index == v.index && vec_dist_sq(g_veh_bounds[i].pos, v.pos) < 0.25f)
            return g_veh_bounds[i].in_bounds;
    }
    bool ok = false;
    if (v.node >= 0 && v.node < g_nav.count && vec_dist(g_nav.nodes[v.node].pos, v.pos) < 6.0f && !bot_out_of_bounds(v.pos)) {
        // A spot beside it, on each of four sides: one that can be walked to is enough.
        float reach = v.radius * 0.8f + 0.35f;
        float base = atan2f(v.fwd.j, v.fwd.i) + 1.5708f;
        for (int side = 0; side < 4 && !ok; side++) {
            float a = base + (float)side * 1.5708f;
            real_point3d beside = { v.pos.x + cosf(a) * reach, v.pos.y + sinf(a) * reach, v.pos.z + 0.3f };
            ok = nav_can_walk_to(beside);
        }
    }
    s_veh_bounds &slot = g_veh_bounds[g_veh_bounds_next++ % BOT_MAX_VEHICLES];
    slot.index = v.index;
    slot.pos = v.pos;
    slot.in_bounds = ok;
    if (bot_tele_on())
        tele_event(g_vehicle_tick, -1, "vbounds", v.type, ok ? 1 : 0);
    return ok;
}

static bool veh_can_see(const s_bot_view *view, const s_bot_vehicle &vehicle, float range = 38.0f)
{
    real_point3d body = vehicle.pos;
    body.z += 0.6f;
    return !view || bot_observes_point(*view, body, vehicle.index, range);
}

static bool veh_choose(long now_tick, int abs, const real_point3d &my_pos, bool carrying, float trip, bool posted,
    const s_bot_view *view)
{
    s_bot_brain &brain = g_brains[abs];
    // In a game won on the objective, a vehicle is for getting to it from far off, not a detour on the way to a
    // place close by (mp_bots_game.inl).
    if (game_objective_first() && trip < 35.0f)
        return false;
    int side = g_obj_players[abs].side;
    float best = 0.0f;
    const s_bot_vehicle *best_v = 0;
    const s_bot_seat *best_s = 0;
    for (int i = 0; i < g_vehicle_count; i++) {
        const s_bot_vehicle &v = g_vehicles[i];
        if (v.index == brain.veh_shun && now_tick < brain.veh_shun_until_tick)
            continue;
        if (v.radius > 4.5f || v.speed > 2.0f || v.flipped || (!view && veh_is_wedged(v, now_tick)))
            continue; // (too big to be anyone's to drive, on the move, on its roof, stuck where it is)
        if (v.side != -1 && v.side != side)
            continue;
        float d = vec_dist(my_pos, v.pos);
        if (d > 30.0f || fabsf(my_pos.z - v.pos.z) > 6.0f || !veh_can_see(view, v))
            continue;
        if (brain.plan_kind != 0 && d > 12.0f)
            continue; // (set off somewhere with a plan: only one close by is worth the turn)
        // Out of bounds: somewhere the bots' map does not reach, or cannot be walked to from it (behind a fence, under
        // the floor, past the edge of the map). Scenery, as far as anyone on foot is concerned.
        if (!veh_in_bounds(v))
            continue;
        for (int k = 0; k < v.seat_count; k++) {
            const s_bot_seat &s = v.seats[k];
            if (s.occupant != NONE || s.role == _veh_seat_boarding)
                continue;
            float worth = 0.0f;
            if (s.role == _veh_seat_driver) {
                // (Nobody drives with a flag or a bomb in their hands.)
                if (carrying || !veh_node_drivable(v.node, v.cls))
                    continue;
                // Something that is only a ride (no gun for whoever drives it): for a long way to go, and not for
                // someone whose job is to stay where they are.
                if (!veh_type_driver_armed(v.type) && (posted || trip < (v.cls >= 2 ? 20.0f : 30.0f) || d > trip * 0.4f))
                    continue;
                worth = veh_driver_worth(v);
                if (worth > 0.0f && trip > 40.0f)
                    worth += 2.0f; // a long way to go
            } else if (s.role == _veh_seat_gunner) {
                if (carrying || posted || !(view ? v.driver != NONE : veh_driver_coming(abs, v)))
                    continue;
                worth = (v.type == _vehicle_type_human_jeep) ? 6.0f : 3.5f;
            } else if (carrying) {
                // With the flag: a lift home, when home is a long way off, the driver is already sitting there and
                // the vehicle is right here.
                if (v.driver == NONE || trip < 35.0f || d > 12.0f)
                    continue;
                worth = 6.0f;
            } else {
                if (posted || !(view ? v.driver != NONE : veh_driver_coming(abs, v)))
                    continue;
                worth = (trip > 40.0f) ? 3.0f : 0.0f;
            }
            if (worth <= 0.0f || (!view && veh_seat_spoken_for(abs, s.unit_index, s.seat_index)))
                continue;
            float score = worth - d * 0.22f;
            if (score > best) {
                best = score;
                best_v = &v;
                best_s = &s;
            }
        }
    }
    if (!best_v)
        return false;
    brain.veh_want = best_v->index;
    brain.veh_seat_unit = best_s->unit_index;
    brain.veh_seat = best_s->seat_index;
    brain.veh_role = best_s->role;
    brain.veh_want_tick = now_tick;
    brain.veh_door_tick = 0;
    brain.veh_board_seen_tick = 0;
    brain.veh_near = vec_dist(my_pos, best_v->pos);
    brain.veh_near_tick = now_tick;
    tele_event(now_tick, abs, "vwant", best_v->type, best_s->role);
    return true;
}

// Where to stand to get into a seat, and what to look at there: the game lets a player in who is within the seat's
// reach of its entry marker, on the open side of it, and looking at it.
static bool veh_seat_entry(const s_bot_seat &s, const real_point3d &from, real_point3d *stand, real_point3d *mark)
{
    const unit_datum *u = (const unit_datum *)object_try_and_get_unsafe_and_verify_type(s.unit_index, _object_mask_unit);
    if (!u)
        return false;
    const unit_definition *def = (const unit_definition *)tag_get(0, u->object.definition_index);
    if (!def || s.seat_index < 0 || s.seat_index >= def->seats.count())
        return false;
    const unit_seat *seat = &def->seats[s.seat_index];
    object_marker markers[4];
    short n = internal_object_get_markers_by_string_id(s.unit_index, seat->entry_marker_name, markers, 4, false);
    if (n <= 0)
        return false;
    int pick = 0;
    float pick_d = 1e30f;
    for (short i = 0; i < n && i < 4; i++) {
        float d = vec_dist_sq(from, markers[i].matrix.position);
        if (d < pick_d) {
            pick_d = d;
            pick = i;
        }
    }
    float r = clampf(seat->entry_radius, 0.5f, 2.5f);
    const real_point3d &m = markers[pick].matrix.position;
    const real_vector3d &f = markers[pick].matrix.forward;
    *mark = m;
    stand->x = m.x + f.i * r * 0.5f;
    stand->y = m.y + f.j * r * 0.5f;
    stand->z = m.z - 0.5f;
    return true;
}

// On foot: is there a vehicle to get into? When there is, `task` becomes the walk to its seat and `look` what to
// look at once there.
static bool veh_on_foot(long now_tick, int abs, const real_point3d &my_pos, bool carrying, bool enemy_near, float trip,
    bool posted, const s_bot_view *view, s_bot_task *task, real_point3d *look)
{
    s_bot_brain &brain = g_brains[abs];
    if (brain.veh_in != NONE) {
        tele_event(now_tick, abs, "vout", brain.veh_leave, now_tick - brain.veh_in_tick);
        // Out because it went over: put it back on its wheels. Out for anything else: on foot for a while.
        if (brain.veh_leave == _veh_leave_flipped) {
            brain.veh_flip = brain.veh_in;
            brain.veh_flip_until_tick = now_tick + 240;
            brain.veh_shun_until_tick = 0;
            brain.veh_think_tick = now_tick;
        } else {
            brain.veh_think_tick = now_tick + 150 + (long)(bot_rand() % 150u);
        }
        brain.veh_in = NONE;
        brain.veh_leave = 0;
    }
    if (brain.veh_flip != NONE) {
        const s_bot_vehicle *fv = veh_find(brain.veh_flip);
        if (!fv || !veh_can_see(view, *fv) || !fv->flipped || now_tick >= brain.veh_flip_until_tick || enemy_near || carrying ||
            vec_dist(my_pos, fv->pos) > 12.0f)
        {
            brain.veh_flip = NONE;
        } else {
            obj_task(task, _bot_task_board, 1, fv->pos);
            task->object_index = fv->index;
            task->key = -2; // (to turn it over, not to get in)
            task->radius = 1.0f;
            *look = fv->pos;
            return true;
        }
    }
    if (!g_veh_ready || g_vehicle_count == 0) {
        brain.veh_want = NONE;
        return false;
    }
    int side = g_obj_players[abs].side;
    const s_bot_vehicle *v = 0;
    const s_bot_seat *s = 0;
    if (brain.veh_want != NONE) {
        v = veh_find(brain.veh_want);
        const bool visible = v && veh_can_see(view, *v);
        if (view && !visible && brain.veh_board_seen_tick > 0 &&
            now_tick - brain.veh_board_seen_tick <= 90 && !carrying) {
            // Walk to the last observed entry point. Refresh the seat and vehicle state only after another sighting.
            obj_task(task, _bot_task_board, 1, brain.veh_board_pos);
            task->object_index = brain.veh_seat_unit;
            task->key = (int)brain.veh_seat;
            task->radius = 1.0f;
            *look = brain.veh_board_look;
            return true;
        }
        s = v ? veh_seat_of(*v, brain.veh_seat_unit, brain.veh_seat) : 0;
        bool ok = (visible && s && s->occupant == NONE && !v->flipped && v->speed < 3.0f && (v->side == -1 || v->side == side) &&
            !(carrying && s->role != _veh_seat_passenger));
        if (ok && s->role != _veh_seat_driver && !(view ? v->driver != NONE : veh_driver_coming(abs, *v)))
            ok = false;
        if (ok) {
            float d = vec_dist(my_pos, v->pos);
            if (d < brain.veh_near - 1.5f) {
                brain.veh_near = d;
                brain.veh_near_tick = now_tick;
            }
            // Getting no nearer, or too long getting there: it is not worth it after all.
            if (now_tick - brain.veh_near_tick > 120 || now_tick - brain.veh_want_tick > 450) {
                tele_event(now_tick, abs, "vgiveup", v->type, 10 + s->role);
                brain.veh_shun = brain.veh_want;
                brain.veh_shun_until_tick = now_tick + 1800;
                ok = false;
            }
        }
        if (!ok) {
            brain.veh_want = NONE;
            brain.veh_think_tick = now_tick + 30;
            v = 0;
            s = 0;
        }
    }
    if (brain.veh_want == NONE) {
        if (now_tick < brain.veh_think_tick || enemy_near)
            return false;
        brain.veh_think_tick = now_tick + 40 + (long)(bot_rand() % 40u);
        if (!veh_choose(now_tick, abs, my_pos, carrying, trip, posted, view))
            return false;
        v = veh_find(brain.veh_want);
        s = v ? veh_seat_of(*v, brain.veh_seat_unit, brain.veh_seat) : 0;
        if (!v || !s) {
            brain.veh_want = NONE;
            return false;
        }
    }
    real_point3d stand, mark;
    if (!veh_seat_entry(*s, my_pos, &stand, &mark)) {
        stand = v->pos;
        mark = v->pos;
    }
    obj_task(task, _bot_task_board, 1, stand);
    task->object_index = s->unit_index;
    task->key = (int)s->seat_index;
    task->radius = 1.0f;
    // Nearly there, and it is something to fight from: getting in comes before the fight.
    if (vec_dist(my_pos, stand) < 7.0f && (s->role == _veh_seat_gunner || veh_type_driver_armed(v->type)))
        task->weight = 2;
    brain.veh_board_seen_tick = now_tick;
    brain.veh_board_pos = stand;
    brain.veh_board_look = mark;
    *look = mark;
    // Standing at the door and not let in: leave this one alone for a while.
    if (vec_dist_2d(my_pos, stand) < 1.0f) {
        if (brain.veh_door_tick == 0) {
            brain.veh_door_tick = now_tick;
        } else if (now_tick - brain.veh_door_tick > 75) {
            tele_event(now_tick, abs, "vgiveup", v->type, s->role);
            brain.veh_shun = brain.veh_want;
            brain.veh_shun_until_tick = now_tick + 450;
            brain.veh_want = NONE;
            return false;
        }
    } else {
        brain.veh_door_tick = 0;
    }
    return true;
}

// ---- In the seat ----
struct s_veh_ctx {
    long now_tick;
    long abs;
    player_datum *me;
    unit_datum *my_unit;
    s_bot_brain *brain;
    const s_bot_skill_profile *skill;
    float dt;
    real_point3d my_pos, my_eye;
    bool has_enemy; // a recognized enemy in sight
    bool experimental;
    const s_obj_player *known_players;
    real_point3d enemy_pos;
    real_vector3d enemy_vel;
    float enemy_dist;
    long enemy_vehicle_index;
    bool has_enemy_area;
    real_point3d enemy_area_pos;
    const s_bot_task *task;
    bool carrying;
    float cur_shield;
    player_action *action;
};

static float veh_yaw_to(const real_point3d &from, const real_point3d &to)
{
    return atan2f(to.y - from.y, to.x - from.x);
}

// Somewhere to drive to when there is nothing else to go to: a waypoint a fair way off that a vehicle can reach.
// (With `around`: somewhere within `within` of that place, for someone whose job is to stay by it.)
static int veh_pick_roam(const s_bot_vehicle &v, const s_veh_ctx &c, const real_point3d *around = 0, float within = 0.0f)
{
    int best = -1;
    float best_score = -1e30f;
    for (int tries = 0; tries < (around ? 80 : 24) && g_nav.count > 0; tries++) {
        int cand = (int)(bot_rand() % (unsigned int)g_nav.count);
        if (!veh_node_drivable(cand, v.cls))
            continue;
        const real_point3d &p = g_nav.nodes[cand].pos;
        float d = vec_dist_2d(v.pos, p);
        float score;
        if (around) {
            if (d < 8.0f || vec_dist_2d(*around, p) > within)
                continue;
            score = bot_rand_float() * 6.0f;
        } else {
            if (d < 18.0f)
                continue;
            score = bot_rand_float() * 6.0f - fabsf(d - 45.0f) * 0.05f;
        }
        if (c.has_enemy_area)
            score -= vec_dist_2d(c.enemy_area_pos, p) * 0.15f;
        if (score > best_score) {
            best_score = score;
            best = cand;
        }
    }
    return best;
}

static bool bot_vehicle_act(const s_veh_ctx &c)
{
    s_bot_brain &brain = *c.brain;
    const long now_tick = c.now_tick;
    const long route_observer = c.experimental ? c.abs : NONE;
    const long abs = c.abs;
    const s_bot_skill_profile &skill = *c.skill;
    const float dt = c.dt;
    const s_bot_task &task = *c.task;
    player_action *action = c.action;

    const long seat_unit = c.my_unit->object.parent_object_index;
    const short seat_index = c.my_unit->unit.parent_seat_index;
    const long root = object_get_ultimate_parent(c.me->unit_index);
    const s_bot_vehicle *v = veh_find(root);
    const s_bot_seat *seat = v ? veh_seat_of(*v, seat_unit, seat_index) : 0;
    const int role = seat ? (int)seat->role : _veh_seat_passenger;
    const int type = v ? v->type : _vehicle_type_none;
    if (brain.veh_in != root || (v && seat))
        brain.veh_known_tick = now_tick;

    if (brain.veh_in != root) {
        brain.veh_in = root;
        brain.veh_in_tick = now_tick;
        brain.veh_want = NONE;
        brain.veh_route_count = 0;
        brain.veh_route_at = 0;
        brain.veh_route_tick = 0;
        brain.veh_stuck_pos = c.my_pos;
        brain.veh_stuck_tick = now_tick;
        brain.veh_stuck_count = 0;
        brain.veh_stuck_last_tick = now_tick;
        brain.veh_reverse_until_tick = 0;
        brain.veh_leave = 0;
        brain.veh_alone_tick = now_tick;
        brain.veh_goal_node = -1;
        brain.veh_goal_tick = 0;
        brain.veh_orbit = (bot_rand() & 1) ? 1 : -1;
        brain.veh_orbit_tick = now_tick + 60;
        tele_event(now_tick, abs, "venter", type, role);
    }
    // (What the bot was doing on foot is over: it starts afresh when it gets out.)
    brain.goal_node = -1;
    brain.next_node = -1;
    brain.route_step_node = -1;
    brain.route_from_node = -1;
    brain.cover_node = -1;
    brain.hold_node = -1;
    brain.fight_spot_node = -1;
    brain.hold_until_tick = 0;
    brain.retreat_until_tick = 0;
    brain.stuck_check_pos = c.my_pos;
    brain.stuck_check_tick = now_tick;
    brain.still_tick = now_tick;
    brain.last_pos = c.my_pos;

    float move_fwd = 0.0f, move_left = 0.0f, trigger = 0.0f;
    unsigned long flags = 0;
    unsigned short button_flags = 0;
    float want_yaw = brain.yaw, want_pitch = 0.0f;
    float turn_gain = 1.0f;
    int leave = 0;
    int branch = 20 + role; // (the "br" of the log line: 21 driving, 22 at a gun, 23 riding)

    const float hull_yaw = v ? atan2f(v->fwd.j, v->fwd.i) : brain.yaw;
    const real_point3d vpos = v ? v->pos : c.my_pos;
    const float fwd_speed = v ? (v->vel.i * v->fwd.i + v->vel.j * v->fwd.j) : 0.0f;
    const bool can_fire = (role == _veh_seat_gunner || role == _veh_seat_passenger ||
        (role == _veh_seat_driver && veh_type_driver_armed(type)));

    // The gun this seat fires: the vehicle's for its driver or gunner, the bot's own for someone riding.
    long gun_owner = NONE;
    long gun = can_fire ? unit_get_active_primary_weapon(unit_get_aiming_unit_index(c.me->unit_index), &gun_owner) : NONE;
    float reach = 0.0f;
    if (gun != NONE) {
        const object_datum *g = (const object_datum *)object_try_and_get_unsafe_and_verify_type(gun, _object_mask_weapon);
        if (g) {
            s_bot_weapon_use use;
            bot_weapon_use(g->definition_index, false, &use);
            reach = use.reach;
            if (role != _veh_seat_passenger && reach < 40.0f)
                reach = 40.0f; // (a vehicle's gun carries further than the hand weapons these figures are made for)
        } else {
            gun = NONE;
        }
    }

    // ---- Aiming at whoever is in sight, as on foot: a reaction time, a slightly old read of them, a hand that drifts
    bool reaction_ready = (c.has_enemy && now_tick >= brain.target_reaction_until_tick);
    if (now_tick >= brain.aim_drift_next_tick) {
        brain.aim_drift_goal_yaw = bot_rand_signed() * skill.aim_jitter;
        brain.aim_drift_goal_pitch = bot_rand_signed() * skill.aim_jitter * 0.55f;
        brain.aim_drift_next_tick = now_tick + 16 + (long)(bot_rand() % 16u);
    }
    {
        float drift_lerp = clampf(dt * 3.2f, 0.0f, 1.0f);
        brain.aim_drift_yaw += (brain.aim_drift_goal_yaw - brain.aim_drift_yaw) * drift_lerp;
        brain.aim_drift_pitch += (brain.aim_drift_goal_pitch - brain.aim_drift_pitch) * drift_lerp;
    }
    bool aiming = false;
    float enemy_yaw = brain.yaw, enemy_pitch = 0.0f;
    real_point3d aim_pt = c.enemy_pos;
    if (c.has_enemy && reaction_ready) {
        int delay = skill.track_delay_ticks;
        if (delay > brain.track_count - 1)
            delay = brain.track_count - 1;
        if (delay < 0)
            delay = 0;
        int sample = (brain.track_head - delay + BOT_TRACK_HISTORY) % BOT_TRACK_HISTORY;
        aim_pt = brain.track_pos[sample];
        const real_vector3d &seen_vel = brain.track_vel[sample];
        aim_pt.z += (c.enemy_vehicle_index != NONE) ? 0.25f : 0.42f;
        float flight = 0.0f;
        if (gun != NONE) {
            flight = weapon_estimate_time_to_target(gun, 0, c.enemy_dist);
            if (!(flight >= 0.0f) || flight > 3.0f)
                flight = 0.0f;
            if (flight > 1.2f)
                flight = 1.2f;
        }
        float ahead = (float)delay * dt + 0.9f / skill.aim_gain + flight * skill.lead_accuracy;
        aim_pt.x += seen_vel.i * ahead;
        aim_pt.y += seen_vel.j * ahead;
        aim_pt.z += seen_vel.k * ahead * 0.5f;
        float dx = aim_pt.x - c.my_eye.x, dy = aim_pt.y - c.my_eye.y, dz = aim_pt.z - c.my_eye.z;
        float hd = sqrtf(dx * dx + dy * dy);
        enemy_yaw = wrap_yaw(atan2f(dy, dx) + brain.aim_drift_yaw);
        enemy_pitch = clampf(atan2f(dz, hd > 0.05f ? hd : 0.05f) + brain.aim_drift_pitch, -1.35f, 1.35f);
        aiming = true;
    }
    const bool enemy_on_foot = (c.has_enemy && c.enemy_vehicle_index == NONE);

    // ---- Reasons to get out that hold for any seat
    if (!v || !seat) {
        // Not found this tick: just got in, or the vehicle is being destroyed. Sit tight for a moment; if it is
        // still not there, it is a wreck (one the bot boarded and beat in, say), and nothing to stay on.
        if (now_tick - brain.veh_known_tick > 30)
            leave = _veh_leave_wreck;
    } else if (v->flipped) {
        leave = _veh_leave_flipped;
    } else if (role != _veh_seat_gunner && (task.kind == _bot_task_take || task.kind == _bot_task_stand) &&
               vec_dist_2d(vpos, task.pos) < (task.kind == _bot_task_stand ? task.radius + 3.0f : 5.0f) &&
               fabsf(vpos.z - task.pos.z) < 4.0f)
    {
        leave = _veh_leave_on_foot_job;
    } else if (role != _veh_seat_driver && c.carrying && task.kind == _bot_task_carry && vec_dist_2d(vpos, task.pos) < 7.0f) {
        leave = _veh_leave_on_foot_job; // home with the flag
    }
    if (v && seat && role != _veh_seat_driver) {
        // Nobody at the wheel and nobody coming to it, and nothing to shoot at from here: this is going nowhere.
        if (v->driver != NONE || (!c.experimental && veh_driver_coming((int)abs, *v)) || (c.has_enemy && role == _veh_seat_gunner))
            brain.veh_alone_tick = now_tick;
        else if (!leave && now_tick - brain.veh_alone_tick > 120)
            leave = _veh_leave_no_driver;
    }

    // ---- Someone riding, or at a gun: look for something to shoot
    if (role != _veh_seat_driver) {
        if (aiming) {
            want_yaw = enemy_yaw;
            want_pitch = enemy_pitch;
        } else if (c.has_enemy_area && role == _veh_seat_gunner) {
            want_yaw = veh_yaw_to(c.my_pos, c.enemy_area_pos);
        } else {
            want_yaw = hull_yaw;
        }
    }

    // ---- At the wheel
    if (role == _veh_seat_driver && v && seat && !leave) {
        const bool slides = (v->drive == 3);
        const bool spins = (v->drive == 2);
        const bool armed = veh_type_driver_armed(type);
        const float top = (type == _vehicle_type_human_tank) ? 4.5f : 13.0f;
        bool gunner_aboard = false, riders = false;
        for (int k = 0; k < v->seat_count; k++) {
            if (v->seats[k].occupant != NONE && v->seats[k].role == _veh_seat_gunner)
                gunner_aboard = true;
            if (v->seats[k].occupant != NONE && v->seats[k].role != _veh_seat_driver)
                riders = true;
        }

        // Where to: the job in hand, whoever was last seen, where the enemy is thought to be, anywhere.
        real_point3d goal = vpos;
        bool have_goal = false;
        bool stop_there = false; // pull up at the end of the route
        bool out_there = false;  // ... and get out
        bool patrol = false;     // stay within reach of the task's place
        if (task.kind == _bot_task_take || task.kind == _bot_task_stand) {
            goal = task.pos;
            have_goal = true;
            stop_there = out_there = true;
        } else if (task.kind == _bot_task_hunt) {
            goal = task.pos;
            have_goal = true;
        } else if (task.kind == _bot_task_escort) {
            // Whoever is being looked after: drive to them and wait there. (Someone carrying a flag can then get on.)
            goal = task.pos;
            have_goal = true;
            stop_there = true;
        } else if (task.kind == _bot_task_guard && (armed || gunner_aboard)) {
            // A place to stay by, in something to fight from: drive about near it (below).
            patrol = true;
        } else if (task.kind == _bot_task_guard) {
            // ... in something that is only a ride: drive there and get out.
            goal = task.pos;
            have_goal = true;
            stop_there = out_there = true;
            if (vec_dist_2d(vpos, task.pos) < task.radius + 4.0f && fabsf(vpos.z - task.pos.z) < 4.0f)
                leave = _veh_leave_on_foot_job;
        } else if (brain.has_last_known_enemy && now_tick - brain.target_lost_tick < 240 && (armed || gunner_aboard)) {
            goal = brain.last_known_enemy_pos;
            have_goal = true;
        } else if (c.has_enemy_area && (armed || gunner_aboard)) {
            goal = c.enemy_area_pos;
            have_goal = true;
        }
        if (!have_goal) {
            if (brain.veh_goal_node < 0 || brain.veh_goal_node >= g_nav.count || now_tick >= brain.veh_goal_tick ||
                vec_dist_2d(vpos, g_nav.nodes[brain.veh_goal_node].pos) < 6.0f)
            {
                float within = task.radius > 24.0f ? task.radius : 24.0f;
                brain.veh_goal_node = patrol ? veh_pick_roam(*v, c, &task.pos, within) : veh_pick_roam(*v, c);
                brain.veh_goal_tick = now_tick + 900;
            }
            if (brain.veh_goal_node >= 0) {
                goal = g_nav.nodes[brain.veh_goal_node].pos;
                have_goal = true;
            }
        }

        // The route there.
        float heading = hull_yaw;
        float allowed = 0.0f; // the speed to be doing now
        bool driving = false;
        bool arrived = false;
        if (have_goal) {
            // A route is kept to: worked out afresh when there is none, when where it leads has moved, when the stretch
            // of it in hand is nearly driven, and every ten seconds. (Not every second: a fresh one from a slightly
            // different spot can start the other way, and a vehicle that keeps changing its mind goes nowhere.)
            bool goal_moved = vec_dist_2d(goal, brain.veh_route_goal) > 6.0f;
            bool near_end = (brain.veh_route_count >= BOT_VEH_ROUTE && brain.veh_route_at >= brain.veh_route_count - 4);
            bool replan = now_tick >= brain.veh_route_tick &&
                (brain.veh_route_count == 0 || goal_moved || near_end || now_tick - brain.veh_route_made_tick > 300);
            bool replanned = false;
            int here = -1;
            if (replan) {
                here = veh_nearest_drivable(vpos, v->cls);
                if (here < 0)
                    here = nav_find_nearest(vpos);
            }
            if (replan && here >= 0) {
                replanned = true;
                brain.veh_route_made_tick = now_tick;
                int goal_node = nav_find_nearest(goal);
                bool complete = false;
                brain.veh_route_count = veh_route(here, goal_node, v->cls, brain.veh_route, BOT_VEH_ROUTE, &complete, now_tick, route_observer);
                if (!complete) {
                    // (No way round what it got stuck on: the same way again is better than none.)
                    static short plain[BOT_VEH_ROUTE];
                    bool plain_complete = false;
                    int plain_count = veh_route(here, goal_node, v->cls, plain, BOT_VEH_ROUTE, &plain_complete);
                    if (plain_complete || brain.veh_route_count == 0) {
                        memcpy(brain.veh_route, plain, sizeof(plain));
                        brain.veh_route_count = plain_count;
                        complete = plain_complete;
                    }
                }
                brain.veh_route_at = 0;
                brain.veh_route_complete = complete;
                brain.veh_route_goal = goal;
                brain.veh_route_tick = now_tick + 45 + (long)(bot_rand() % 20u);
                if (brain.veh_route_count == 0 && here == goal_node)
                    brain.veh_route_complete = true;
            }
            int count = brain.veh_route_count;
            int at = brain.veh_route_at;
            for (int i = 0; i < count; i++) {
                if (brain.veh_route[i] < 0 || brain.veh_route[i] >= g_nav.count)
                    count = i; // (the map changed under the route)
            }
            if (count > 0) {
                // Past a waypoint, or near enough to it: on to the next.
                float pass = 1.6f + v->speed * 0.25f;
                while (at < count - 1) {
                    const real_point3d &p0 = g_nav.nodes[brain.veh_route[at]].pos;
                    const real_point3d &p1 = g_nav.nodes[brain.veh_route[at + 1]].pos;
                    if (vec_dist_2d(vpos, p0) < pass || vec_dist_2d(vpos, p1) < vec_dist_2d(p0, p1))
                        at++;
                    else
                        break;
                }
                // Open ground to the waypoint after: steer for that one.
                if (at < count - 1 && (replanned || now_tick >= brain.veh_ahead_tick)) {
                    brain.veh_ahead_tick = now_tick + 4;
                    int tries = replanned ? 8 : 1;
                    while (tries-- > 0 && at < count - 1 &&
                           veh_straight_ok(vpos, g_nav.nodes[brain.veh_route[at + 1]].pos, v->cls))
                    {
                        at++;
                    }
                }
                brain.veh_route_at = at;
                real_point3d target = g_nav.nodes[brain.veh_route[at]].pos;
                float d_t = vec_dist_2d(vpos, target);
                bool last = (at == count - 1);
                bool whole = (count < BOT_VEH_ROUTE); // (a longer route is driven a stretch at a time)
                if (!last) {
                    // The corner coming: slow enough to take it by the time it comes.
                    const real_point3d &next = g_nav.nodes[brain.veh_route[at + 1]].pos;
                    float turn = fabsf(angle_diff(veh_yaw_to(vpos, target), veh_yaw_to(target, next)));
                    float corner = clampf(top - 5.5f * turn, 2.5f, top);
                    allowed = sqrtf(corner * corner + 2.0f * 5.0f * d_t);
                    // (and cut it a little: aim between this waypoint and the next when nearly on this one)
                    if (d_t < 3.0f) {
                        float f = 0.5f * (1.0f - d_t / 3.0f);
                        target.x += (next.x - target.x) * f;
                        target.y += (next.y - target.y) * f;
                    }
                } else if (whole && (stop_there || !brain.veh_route_complete)) {
                    allowed = sqrtf(2.0f * 4.0f * (d_t > 1.5f ? d_t - 1.5f : 0.0f)) + 1.0f;
                    if (d_t < 2.5f)
                        arrived = true;
                } else {
                    allowed = top;
                    if (d_t < 2.5f && whole)
                        arrived = true;
                }
                if (allowed > top)
                    allowed = top;
                // Leaning over (across a slope, a wheel up on something): slowly, or it goes over.
                if (v->drive == 1 && v->up_k < 0.92f && allowed > 7.0f)
                    allowed = 7.0f;
                if (v->drive == 1 && v->up_k < 0.82f && allowed > 4.0f)
                    allowed = 4.0f;
                heading = veh_yaw_to(vpos, target);
                driving = !arrived;
            } else if (brain.veh_route_complete) {
                arrived = true;
            } else {
                // Nothing can be driven to from here.
                if (now_tick - brain.veh_in_tick > 90) {
                    leave = _veh_leave_no_way;
                    // (And nobody else need try: it is left alone while it sits there.)
                    if (brain.veh_leave == 0)
                        veh_mark_wedged(root, vpos, now_tick);
                }
            }
            if (arrived) {
                if (!brain.veh_route_complete && vec_dist_2d(vpos, goal) > 8.0f) {
                    // As near as this gets.
                    if (task.kind != _bot_task_none && !patrol)
                        leave = _veh_leave_end_of_road;
                    else
                        brain.veh_goal_tick = 0;
                } else if (out_there) {
                    leave = _veh_leave_on_foot_job;
                } else if (!stop_there) {
                    brain.veh_goal_tick = 0; // somewhere else next
                }
            }
        }

        // The ground just ahead, as whoever is driving sees it: a drop, a bank or a rock coming up is slowed for.
        // (Most of what turns a jeep over is met at speed: the lip of a platform, a river bank, a boulder.)
        if (v->drive == 1 && driving && fwd_speed > 3.0f) {
            if (now_tick >= brain.veh_probe_tick) {
                brain.veh_probe_tick = now_tick + 3;
                brain.veh_probe_limit = 99.0f;
                float fl = sqrtf(v->fwd.i * v->fwd.i + v->fwd.j * v->fwd.j);
                real_point3d under = { vpos.x, vpos.y, vpos.z + 1.0f };
                real_vector3d down3 = { 0.0f, 0.0f, -3.0f };
                float t0 = 1.0f;
                if (fl > 0.3f && bot_ray_static(under, down3, &t0, 0)) {
                    float base_z = under.z - 3.0f * t0;
                    float fx = v->fwd.i / fl, fy = v->fwd.j / fl;
                    for (int k = 1; k <= 2; k++) {
                        float ahead = 1.5f + fwd_speed * 0.35f * (float)k;
                        float rise = 1.2f + ahead * 0.5f, fall = 1.2f + ahead * 0.6f;
                        real_point3d from = { vpos.x + fx * ahead, vpos.y + fy * ahead, base_z + rise };
                        real_vector3d down = { 0.0f, 0.0f, -(rise + fall) };
                        float t = 1.0f, level = 1.0f;
                        if (!bot_ray_static(from, down, &t, &level)) {
                            brain.veh_probe_limit = 2.5f; // nothing under there
                        } else {
                            float dzg = (from.z - (rise + fall) * t) - base_z;
                            if ((dzg < -(0.45f + ahead * 0.35f) || dzg > 0.45f + ahead * 0.45f || level < 0.86f) &&
                                brain.veh_probe_limit > 3.5f)
                            {
                                brain.veh_probe_limit = 3.5f;
                            }
                        }
                    }
                }
            }
            if (now_tick - brain.veh_probe_tick < 6 && allowed > brain.veh_probe_limit)
                allowed = brain.veh_probe_limit;
        }

        // Teammates on foot in the way: do not run them down.
        if (driving && v->speed > 1.0f) {
            float cy = cosf(hull_yaw), sy = sinf(hull_yaw);
            for (int p = 0; p < 16; p++) {
                const s_obj_player &o = c.known_players[p];
                if (p == abs || !o.present || !o.alive || o.side != g_obj_players[abs].side)
                    continue;
                float rx = o.pos.x - vpos.x, ry = o.pos.y - vpos.y;
                float ahead = rx * cy + ry * sy, across = -rx * sy + ry * cy;
                if (ahead > 0.5f && ahead < 2.5f + v->speed * 0.6f && fabsf(across) < (v->cls >= 2 ? 1.5f : 1.0f) &&
                    fabsf(o.pos.z - vpos.z) < 2.0f)
                {
                    bool aboard = false;
                    for (int k = 0; k < v->seat_count; k++)
                        aboard = aboard || (v->seats[k].occupant == o.unit);
                    if (!aboard)
                        allowed = 0.0f;
                }
            }
        }

        // Teammates on their way to its other seats: wait for them (a few seconds, and not with an enemy in sight).
        if (!c.experimental && driving && !c.has_enemy && now_tick - brain.veh_in_tick < 300) {
            for (int b = 0; b < 16; b++) {
                if (b == abs || !g_obj_players[b].present || !g_obj_players[b].alive)
                    continue;
                if (g_brains[b].veh_want == root && vec_dist_2d(g_obj_players[b].pos, vpos) < 16.0f)
                    allowed = 0.0f;
            }
        }

        // The fight, from the driver's seat.
        bool fighting = false;
        if (c.has_enemy && reaction_ready) {
            float bearing = veh_yaw_to(vpos, aim_pt);
            float off_nose = fabsf(angle_diff(hull_yaw, bearing));
            bool level = fabsf(c.enemy_pos.z - vpos.z) < 2.5f;
            // Is the ground between here and them open? (Looked at a few times a second.)
            if (now_tick >= brain.veh_clear_tick) {
                brain.veh_clear_tick = now_tick + 6;
                float look = c.enemy_dist < 12.0f ? c.enemy_dist : 12.0f;
                real_point3d from = { vpos.x, vpos.y, vpos.z + 0.6f };
                real_vector3d to = { cosf(bearing) * look, sinf(bearing) * look, 0.0f };
                brain.veh_clear = !bot_ray_static(from, to, 0);
            }
            if (now_tick >= brain.veh_orbit_tick) {
                brain.veh_orbit_tick = now_tick + 60 + (long)(bot_rand() % 90u);
                if ((bot_rand() & 3) == 0)
                    brain.veh_orbit = -brain.veh_orbit;
            }
            if ((slides || spins) && armed) {
                // Scorpion, Ghost, Wraith: the gun follows the camera, the stick moves the hull under it.
                fighting = true;
                want_yaw = enemy_yaw;
                want_pitch = enemy_pitch;
                float want_range_near = (type == _vehicle_type_human_tank || v->cls >= 2) ? 12.0f : 6.0f;
                float want_range_far = (type == _vehicle_type_human_tank || v->cls >= 2) ? 45.0f : 14.0f;
                float rel_fwd = 0.0f, rel_left = 0.0f;
                if (c.enemy_dist > want_range_far) {
                    fighting = !driving; // out of reach: carry on along the route, turret on them
                } else if (c.enemy_dist < want_range_near && !(enemy_on_foot && v->cls < 2 && c.enemy_dist < 5.0f)) {
                    rel_fwd = -0.8f;
                    rel_left = 0.5f * (float)brain.veh_orbit;
                } else if (enemy_on_foot && v->cls < 2 && c.enemy_dist < 5.0f && level && brain.veh_clear) {
                    rel_fwd = 1.0f; // close enough to run them over
                } else if (v->cls < 2) {
                    rel_left = (float)brain.veh_orbit; // a Ghost keeps moving across them
                    rel_fwd = (c.enemy_dist > (want_range_near + want_range_far) * 0.5f) ? 0.4f : -0.2f;
                }
                if (fighting) {
                    // (the stick is relative to the camera, which is on the enemy)
                    move_fwd = rel_fwd;
                    move_left = rel_left;
                    // Sliding into something: go the other way round.
                    if (fabsf(rel_left) > 0.3f && now_tick >= brain.veh_side_tick) {
                        brain.veh_side_tick = now_tick + 10;
                        float side_yaw = bearing + 1.5708f * (float)brain.veh_orbit;
                        real_point3d from = { vpos.x, vpos.y, vpos.z + 0.6f };
                        real_vector3d to = { cosf(side_yaw) * 3.0f, sinf(side_yaw) * 3.0f, 0.0f };
                        if (bot_ray_static(from, to, 0))
                            brain.veh_orbit = -brain.veh_orbit;
                    }
                    branch = 24;
                } else {
                    want_yaw = enemy_yaw;
                    want_pitch = enemy_pitch;
                }
            } else if (type == _vehicle_type_chopper && c.enemy_dist < 45.0f && level && brain.veh_clear) {
                // Guns in the nose: point the whole thing at them and keep coming.
                fighting = true;
                want_yaw = enemy_yaw;
                want_pitch = enemy_pitch;
                move_fwd = (off_nose < 1.2f || fwd_speed < 2.0f) ? 1.0f : 0.3f;
                branch = 24;
            } else if (!armed && gunner_aboard && c.enemy_dist < 30.0f && level && brain.veh_clear) {
                // A Warthog with someone on the gun: circle them at the gun's range, never still.
                fighting = true;
                float lean = clampf((c.enemy_dist - 11.0f) * 0.12f, -0.6f, 0.9f); // in when far, out when close
                want_yaw = wrap_yaw(bearing + (float)brain.veh_orbit * (1.5708f - lean));
                move_fwd = 1.0f;
                if (now_tick >= brain.veh_side_tick) {
                    brain.veh_side_tick = now_tick + 8;
                    real_point3d from = { vpos.x, vpos.y, vpos.z + 0.6f };
                    real_vector3d to = { cosf(want_yaw) * 5.0f, sinf(want_yaw) * 5.0f, 0.0f };
                    if (bot_ray_static(from, to, 0))
                        brain.veh_orbit = -brain.veh_orbit;
                }
                branch = 24;
            } else if (!armed && enemy_on_foot && c.enemy_dist < 14.0f && off_nose < 0.7f && level && brain.veh_clear &&
                       fwd_speed > 2.0f)
            {
                // Someone on foot ahead and nothing in between: run them over.
                fighting = true;
                want_yaw = bearing;
                move_fwd = 1.0f;
                branch = 25;
            } else if (!armed && !gunner_aboard && !riders && c.enemy_dist < 9.0f && v->speed < 3.0f && !c.carrying) {
                // Sitting at the wheel of something with no gun, an enemy on top of it: fight on foot.
                leave = _veh_leave_fight;
            }
        }

        // Following the route.
        if (!fighting && driving && !leave) {
            float err = angle_diff(hull_yaw, heading);
            if (fabsf(err) > 1.0f && allowed > 4.0f)
                allowed = 4.0f;
            float speed_now = slides ? v->speed : fwd_speed;
            float throttle = (speed_now < allowed - 0.3f) ? 1.0f : ((speed_now > allowed + 1.5f) ? -0.5f : 0.25f);
            if (allowed <= 0.01f)
                throttle = (v->speed > 0.8f) ? -0.5f : 0.0f;
            bool reversing = (now_tick < brain.veh_reverse_until_tick);
            if (slides) {
                // Slide toward the heading whatever way the hull faces, and turn to face it while doing so.
                if (!aiming) {
                    want_yaw = heading;
                } else {
                    want_yaw = enemy_yaw;
                    want_pitch = enemy_pitch;
                }
                float rel = angle_diff(brain.yaw, reversing ? wrap_yaw(heading + 3.14159f) : heading);
                float t = (throttle > 0.0f) ? throttle : 0.0f;
                if (reversing)
                    t = 0.8f;
                move_fwd = cosf(rel) * t;
                move_left = sinf(rel) * t;
                if (throttle < 0.0f && !reversing) {
                    // (too fast: push back against the way it is going)
                    float vy = atan2f(v->vel.j, v->vel.i);
                    float back = angle_diff(brain.yaw, wrap_yaw(vy + 3.14159f));
                    move_fwd = cosf(back) * 0.5f;
                    move_left = sinf(back) * 0.5f;
                }
            } else {
                // Wheels: the hull turns toward where the camera looks, going forward or back.
                // What it wants is behind it and it is not going fast: back up, the nose swinging round.
                // (A Wraith turns where it stands: it waits for its nose to come round, then goes.)
                if (spins && !reversing && fabsf(err) > 0.7f)
                    throttle = 0.0f;
                if (!spins && !reversing && fabsf(err) > 2.2f && fwd_speed < 2.5f) {
                    brain.veh_reverse_until_tick = now_tick + 30;
                    reversing = true;
                }
                // Going over (a wheel up a bank, the side of a hill): off the throttle and back down the way it came.
                if (!spins && v->up_k < 0.72f && !reversing && fwd_speed > -0.5f) {
                    brain.veh_reverse_until_tick = now_tick + 25;
                    brain.veh_stuck_reverse = 2;
                    brain.veh_route_tick = 0;
                    reversing = true;
                }
                if (reversing && brain.veh_stuck_reverse == 0 && fabsf(err) < 0.9f) {
                    brain.veh_reverse_until_tick = 0;
                    reversing = false;
                }
                want_yaw = heading;
                turn_gain = 2.0f;
                if (reversing) {
                    move_fwd = -1.0f;
                    if (brain.veh_stuck_reverse == 2)
                        want_yaw = hull_yaw; // (straight back down)
                    else if (brain.veh_stuck_reverse != 0)
                        want_yaw = wrap_yaw(hull_yaw + 0.7f * (float)brain.veh_orbit); // (backing off something: swing out)
                } else {
                    move_fwd = throttle;
                    if (throttle < 0.0f && fwd_speed > allowed + 2.5f)
                        flags |= (1UL << 1); // the brake
                }
            }
            if (!reversing)
                brain.veh_stuck_reverse = 0;
            // Clear road ahead: the boost, where there is one.
            {
                if (type != _vehicle_type_human_jeep && type != _vehicle_type_human_tank && allowed >= top - 0.5f && fabsf(err) < 0.15f && !reversing &&
                    brain.veh_route_at + 2 < brain.veh_route_count)
                {
                    flags |= (1UL << 11);
                }
            }
        } else if (!fighting && !leave) {
            // Nowhere to go this tick: stand on the brake, and look about.
            if (v->drive == 1 && v->speed > 0.5f)
                flags |= (1UL << 1);
            if (aiming) {
                want_yaw = enemy_yaw;
                want_pitch = enemy_pitch;
            } else if (c.has_enemy_area) {
                want_yaw = veh_yaw_to(vpos, c.enemy_area_pos);
            }
        }

        if (bot_tele_on() && (now_tick % 10) == 0) {
            char line[320];
            int at = brain.veh_route_at;
            int node = (at >= 0 && at < brain.veh_route_count) ? brain.veh_route[at] : -1;
            csnzprintf(line, sizeof(line),
                "botsim VD t=%ld p=%d ty=%d x=%ld y=%ld z=%ld hull=%ld head=%ld cam=%ld sp=%ld fs=%ld al=%ld mf=%ld ml=%ld fl=%lu rev=%d dr=%d fi=%d ar=%d at=%d n=%d cnt=%d cmp=%d tx=%ld ty2=%ld up=%ld gk=%d\n",
                now_tick, abs, type, (long)(vpos.x * 100.0f), (long)(vpos.y * 100.0f), (long)(vpos.z * 100.0f),
                (long)(hull_yaw * 100.0f), (long)(heading * 100.0f), (long)(brain.yaw * 100.0f), (long)(v->speed * 100.0f),
                (long)(fwd_speed * 100.0f), (long)(allowed * 100.0f), (long)(move_fwd * 100.0f), (long)(move_left * 100.0f),
                (unsigned long)(flags & 0xFFFul), now_tick < brain.veh_reverse_until_tick ? 1 : 0, driving ? 1 : 0,
                fighting ? 1 : 0, arrived ? 1 : 0, at, brain.veh_route_count, brain.veh_route_count,
                brain.veh_route_complete ? 1 : 0,
                node >= 0 && node < g_nav.count ? (long)(g_nav.nodes[node].pos.x * 100.0f) : 0L,
                node >= 0 && node < g_nav.count ? (long)(g_nav.nodes[node].pos.y * 100.0f) : 0L,
                (long)(v->up_k * 100.0f), (int)task.kind);
            bot_tele_out(line);
        }

        // Pushing and not moving: back off and try again; a few times of that and it is not worth staying in.
        bool pushing = (fabsf(move_fwd) > 0.5f || fabsf(move_left) > 0.5f);
        if (now_tick - brain.veh_stuck_last_tick > 450)
            brain.veh_stuck_count = 0;
        if (!pushing || vec_dist_2d(vpos, brain.veh_stuck_pos) > 1.0f) {
            brain.veh_stuck_pos = vpos;
            brain.veh_stuck_tick = now_tick;
        } else if (now_tick - brain.veh_stuck_tick > 40) {
            brain.veh_stuck_tick = now_tick;
            brain.veh_stuck_last_tick = now_tick;
            brain.veh_stuck_count++;
            tele_event(now_tick, abs, "vstuck", brain.veh_stuck_count, type);
            // The second time at the same business: that way is not one. The waypoint it was making for is left out
            // of routes for a while, and the next one goes round.
            if (brain.veh_stuck_count >= 2 && brain.veh_stuck_count < 5 && brain.veh_route_at >= 0 &&
                brain.veh_route_at < brain.veh_route_count)
            {
                int node = brain.veh_route[brain.veh_route_at];
                if (node >= 0 && node < g_nav.count && !veh_node_blocked(node, now_tick, route_observer)) {
                    veh_block_node(node, now_tick, route_observer);
                    tele_event(now_tick, abs, "vreroute", node, brain.veh_stuck_count);
                }
            }
            if (brain.veh_stuck_count >= 5) {
                leave = _veh_leave_stuck;
                veh_mark_wedged(root, vpos, now_tick);
            } else if (now_tick < brain.veh_reverse_until_tick) {
                brain.veh_reverse_until_tick = 0; // backing got it nowhere either: forward again
                brain.veh_stuck_reverse = 0;
            } else {
                brain.veh_reverse_until_tick = now_tick + 35;
                brain.veh_stuck_reverse = 1;
                brain.veh_orbit = -brain.veh_orbit;
                brain.veh_route_tick = 0;
                brain.veh_route_count = 0;
            }
        }
    }

    // ---- Turning the camera: as on foot, quickly when far off and gently as it arrives. (Steering is quicker than
    // aiming: there is nothing to line up.)
    if (c.experimental) {
        const float acceleration = skill.aim_turn_rate * 6.0f;
        brain.turn_yaw_rate = bot_turn_rate(brain.turn_yaw_rate, angle_diff(brain.yaw, want_yaw),
            skill.aim_gain * turn_gain, skill.aim_turn_rate, acceleration, dt);
        brain.turn_pitch_rate = bot_turn_rate(brain.turn_pitch_rate, want_pitch - brain.pitch,
            skill.aim_gain * turn_gain, skill.aim_turn_rate * 0.85f, acceleration * 0.85f, dt);
        brain.yaw = wrap_yaw(brain.yaw + brain.turn_yaw_rate * dt);
        const float next_pitch = brain.pitch + brain.turn_pitch_rate * dt;
        brain.pitch = clampf(next_pitch, -1.40f, 1.40f);
        if (brain.pitch != next_pitch)
            brain.turn_pitch_rate = 0.0f;
    } else {
        float max_step = skill.aim_turn_rate * dt * (turn_gain > 1.0f ? 1.3f : 1.0f);
        float close_frac = clampf(skill.aim_gain * turn_gain * dt, 0.0f, 0.9f);
        float d_yaw = clampf(angle_diff(brain.yaw, want_yaw) * close_frac, -max_step, max_step);
        float d_pitch = clampf((want_pitch - brain.pitch) * close_frac, -max_step * 0.85f, max_step * 0.85f);
        brain.yaw = wrap_yaw(brain.yaw + d_yaw);
        brain.pitch = clampf(brain.pitch + d_pitch, -1.40f, 1.40f);
    }

    // ---- The trigger: when the gun is on them and they are in its reach
    if (aiming && can_fire && gun != NONE && !leave) {
        float e_yaw = angle_diff(brain.yaw, enemy_yaw), e_pitch = enemy_pitch - brain.pitch;
        float err = sqrtf(e_yaw * e_yaw + e_pitch * e_pitch);
        float size = clampf(0.55f / (c.enemy_dist > 1.0f ? c.enemy_dist : 1.0f), 0.02f, 0.30f);
        if (c.enemy_vehicle_index != NONE)
            size *= 2.0f;
        bool lined_up = (err < size + 0.03f);
        if (role == _veh_seat_driver && veh_type_hull_guns(type))
            lined_up = lined_up && fabsf(angle_diff(hull_yaw, enemy_yaw)) < size + 0.12f;
        if (c.experimental)
            lined_up = brain.first_fire_alignment.update(now_tick, lined_up);
        if (lined_up && c.enemy_dist <= reach) {
            if (c.experimental)
                brain.first_fire_alignment.requested = true;
            trigger = 1.0f;
            flags |= (1UL << 18);
        }
    }

    // Clinging to an enemy's vehicle: hit it (the hatch of a tank comes off, and then whoever is under it).
    if (role == _veh_seat_boarding && !leave && ((now_tick + abs) % 24) == 0)
        flags |= (1UL << 5);

    // ---- Getting out: stop first, then the action button until out
    if (leave && brain.veh_leave == 0) {
        brain.veh_leave = leave;
        brain.veh_leave_tick = now_tick;
        tele_event(now_tick, abs, "vleave", leave, type);
    }
    if (brain.veh_leave != 0) {
        if (role == _veh_seat_driver) {
            move_fwd = 0.0f;
            move_left = 0.0f;
            if (v && v->drive == 1)
                flags |= (1UL << 1);
            flags &= ~(1UL << 11);
        }
        long since = now_tick - brain.veh_leave_tick;
        if ((role != _veh_seat_driver || !v || v->speed < 3.5f || since > 45) && (since % 12) == 0)
            button_flags |= (1 << 1);
        brain.veh_shun = root;
        brain.veh_shun_until_tick = now_tick + ((brain.veh_leave == _veh_leave_on_foot_job) ? 240
            : (brain.veh_leave == _veh_leave_no_way || brain.veh_leave == _veh_leave_stuck) ? 1800 : 600);
        // (Changed its mind: say the flag was taken by someone else while it was pulling up.)
        if (!leave && since > 90) {
            brain.veh_leave = 0;
        }
    }

    brain.mode = (c.has_enemy) ? 1 : 0;

    if (bot_tele_on()) {
        brain.tele_distance += vec_dist_2d(c.my_pos, brain.tele_last_pos);
        brain.tele_last_pos = c.my_pos;
        if (now_tick >= brain.tele_next_tick) {
            brain.tele_next_tick = now_tick + 30;
            // (am: the rounds in the gun this seat fires, to see that a held trigger is in fact firing it.)
            const weapon_datum *gw = (gun != NONE)
                ? (const weapon_datum *)object_try_and_get_unsafe_and_verify_type(gun, _object_mask_weapon) : 0;
            int rounds = gw ? (int)gw->magazines[0].rounds_loaded : -1;
            char line[320];
            csnzprintf(line, sizeof(line),
                "botsim S t=%ld p=%ld x=%ld y=%ld z=%ld sh=%ld m=%s tg=%ld vis=%d v=-999 d=%ld f=%d br=%d w=0 ed=%ld rz=0 wd=-1 pi=%ld aa=-1 tk=%d td=%ld vt=%d vs=%ld vr=%d am=%d\n",
                now_tick, abs, (long)(c.my_pos.x * 100.0f), (long)(c.my_pos.y * 100.0f), (long)(c.my_pos.z * 100.0f),
                (long)(c.cur_shield * 100.0f), k_bot_mode_names[brain.mode], -1L, c.has_enemy ? 1 : 0,
                (long)(brain.tele_distance * 100.0f), trigger > 0.0f ? 1 : 0, branch,
                c.has_enemy ? (long)(c.enemy_dist * 100.0f) : -1L, (long)(brain.pitch * 100.0f),
                task.kind * 10 + task.weight, task.kind != _bot_task_none ? (long)(vec_dist(c.my_pos, task.pos) * 100.0f) : -1L,
                type, v ? (long)(v->speed * 100.0f) : -1L, brain.veh_route_count - brain.veh_route_at, rounds);
            bot_tele_out(line);
            brain.tele_distance = 0.0f;
        }
    }

    action->unit_valid = 1;
    action->unit_flags = (unsigned long)(c.my_unit->unit.unit_input_flags & 0xFu);
    action->facing.yaw = brain.yaw;
    action->facing.pitch = brain.pitch;
    action->move.x = clampf(move_fwd, -1.0f, 1.0f);
    action->move.y = clampf(move_left, -1.0f, 1.0f);
    action->primary = trigger;
    action->secondary = 0.0f;
    action->flags = flags;
    action->action_flags = (unsigned short)(button_flags & 0x3FFFu);
    s_unit_weapon_set weapons = c.my_unit->unit.desired_weapon_set;
    if (weapons.set_identifier < -1) weapons.set_identifier = -1;
    if (weapons.set_identifier > 30) weapons.set_identifier = 30;
    for (int wi = 0; wi < 2; wi++) {
        if (weapons.weapon_indices[wi] < -1) weapons.weapon_indices[wi] = -1;
        if (weapons.weapon_indices[wi] > 6) weapons.weapon_indices[wi] = 6;
    }
    action->weapons = weapons;
    short grenade = c.my_unit->unit.desired_grenade_index;
    action->grenade = (short)(grenade < -1 ? -1 : (grenade > 6 ? 6 : grenade));
    action->zoom = -1;
    action->velocity_exceeds_motion_tracker_threshold = (v && v->speed > 1.0f);
    return true;
}
