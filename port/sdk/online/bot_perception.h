#ifndef PORT_ONLINE_BOT_PERCEPTION_H
#define PORT_ONLINE_BOT_PERCEPTION_H

#include "math/real_math_types.h"
#include <math.h>

// Angles and error are in radians. Rate and acceleration limits apply per simulation second.
inline float bot_turn_rate(float rate, float error, float gain, float max_rate, float acceleration, float dt)
{
    constexpr float settle_angle = 0.002f;
    const float distance = fabsf(error);
    const float remaining = distance > settle_angle ? distance - settle_angle : 0.0f;
    const float braking_rate = sqrtf(2.0f * acceleration * remaining);
    const float rate_limit = braking_rate < max_rate ? braking_rate : max_rate;
    const float proportional_rate = remaining * gain;
    const float desired_speed = proportional_rate < rate_limit ? proportional_rate : rate_limit;
    const float desired_rate = error < 0.0f ? -desired_speed : desired_speed;
    const float change = acceleration * dt;
    const float delta = desired_rate - rate;
    return rate + (delta < -change ? -change : delta > change ? change : delta);
}

// Before the first firearm request at a contact, confirm alignment on consecutive simulation ticks.
struct s_bot_fire_alignment {
    long last_aligned_tick;
    int consecutive_samples;
    bool requested;

    bool update(long tick, bool aligned)
    {
        if (requested)
            return aligned;
        if (!aligned) {
            consecutive_samples = 0;
            return false;
        }
        if (consecutive_samples == 0 || tick < last_aligned_tick || tick - last_aligned_tick > 1) {
            consecutive_samples = 1;
        } else if (tick != last_aligned_tick) {
            consecutive_samples = 2;
        }
        last_aligned_tick = tick;
        return consecutive_samples == 2;
    }
};

// An observation is local to one bot. Store evidence here only after its sensor has admitted it.
template<typename T>
struct s_bot_observation {
    T value;
    long tick;
    long lifetime;
    bool valid;

    void record(const T &sample, long now, long ticks)
    {
        value = sample;
        tick = now;
        lifetime = ticks;
        valid = true;
    }

    const T *read(long now) const
    {
        return valid && now >= tick && now - tick <= lifetime ? &value : nullptr;
    }

    const T *take(long now)
    {
        const T *sample = read(now);
        valid = false;
        return sample;
    }
};

struct s_bot_visual_contact {
    real_point3d position;
    real_vector3d velocity;
    long unit_index;
    bool enemy;
    float shield_estimate;
    long exposure_started_tick;
    bool recognized;
    float motion_confidence;
};

struct s_bot_grenade_sighting {
    long object_index;
    real_point3d position;
};

struct s_bot_perception {
    s_bot_observation<s_bot_visual_contact> players[16];
    s_bot_observation<real_point3d> sound;
    s_bot_observation<float> damage_bearing;
    s_bot_observation<s_bot_grenade_sighting> grenade;

    const s_bot_visual_contact &see_player(int slot, long unit, const real_point3d &position,
        bool enemy, long tick, float tick_seconds, int recognition_ticks)
    {
        auto &observation = players[slot];
        s_bot_visual_contact contact = { position, {}, unit, enemy, 1.0f, tick, false, 0.0f };
        const s_bot_visual_contact *previous = observation.read(tick);
        const long elapsed = tick - observation.tick;
        const bool continuous = previous && previous->unit_index == unit && previous->enemy == enemy && elapsed <= 1;
        if (continuous)
            contact.exposure_started_tick = previous->exposure_started_tick;
        // Only an uninterrupted look earns recognition. Once recognized, keep it while the sightline holds.
        contact.recognized = (continuous && previous->recognized) ||
            tick - contact.exposure_started_tick + 1 >= recognition_ticks;
        if (continuous && elapsed == 0) {
            contact.velocity = previous->velocity;
            contact.motion_confidence = previous->motion_confidence;
        } else if (continuous && tick_seconds > 0.0f) {
            const real_vector3d velocity = {
                (position.x - previous->position.x) / tick_seconds,
                (position.y - previous->position.y) / tick_seconds,
                (position.z - previous->position.z) / tick_seconds
            };
            const float speed_squared = velocity.i * velocity.i + velocity.j * velocity.j + velocity.k * velocity.k;
            // An implausible jump or a gap in sight supplies no motion estimate.
            if (speed_squared <= 225.0f) {
                const real_vector3d &old_velocity = previous->velocity;
                const float old_speed_squared = old_velocity.i * old_velocity.i + old_velocity.j * old_velocity.j +
                    old_velocity.k * old_velocity.k;
                const float dx = velocity.i - old_velocity.i;
                const float dy = velocity.j - old_velocity.j;
                const float dz = velocity.k - old_velocity.k;
                const float change = (dx * dx + dy * dy + dz * dz) / (speed_squared + old_speed_squared + 4.0f);
                // Trust steady motion gradually and cut the lead immediately when the observed direction changes.
                const float consistent = change < 1.0f ? 1.0f - change : 0.0f;
                const float supported = 0.25f + 0.75f * consistent;
                const float recovered = previous->motion_confidence + 0.25f;
                contact.motion_confidence = supported < recovered ? supported : recovered;
                contact.velocity = velocity;
            }
        }
        observation.record(contact, tick, 24);
        return observation.value;
    }
};

#endif
