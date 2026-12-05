// port/sdk/input/modern_stick.h: a controller's look stick as the Modern setting of Controller Aiming reads it
// ([input] controller_aiming = modern, port_input_modern_aiming; tu/blamlibxbox/input_abstraction.cpp).
//
// Halo 3 itself (Original) cuts a dead zone out of each axis on its own (26.5% of the right stick's travel: a cross,
// so a stick near an axis turns along that axis only), then stretches the stick's circle to a square. Modern reads the
// stick as one direction and one distance:
//   - a round dead zone in the middle, PORT_MODERN_STICK_INNER of the travel, and full deflection reached
//     PORT_MODERN_STICK_OUTER before the rim (a worn stick still reaches it);
//   - the direction is the stick's own, except for a narrow band along each axis (PORT_MODERN_STICK_AXIAL of the travel
//     wide, so a few degrees at full deflection, and at most PORT_MODERN_STICK_AXIAL_LIMIT of the direction near the
//     middle) where the other axis reads zero: a level turn stays level. Past the band the other axis grows from zero,
//     with no step.
// Header only: the game's side and its test include it.
#ifndef PORT_INPUT_MODERN_STICK_H
#define PORT_INPUT_MODERN_STICK_H

#define PORT_MODERN_STICK_INNER 0.12f
#define PORT_MODERN_STICK_OUTER 0.03f
#define PORT_MODERN_STICK_AXIAL 0.04f
#define PORT_MODERN_STICK_AXIAL_LIMIT 0.20f

// The stick at (raw_x, raw_y) (XInput's: -32768..32767 an axis, right and up positive) as a vector no longer than 1.
// Returns 0, with both zero, inside the dead zone.
static inline int port_modern_stick(short raw_x, short raw_y, float *out_x, float *out_y)
{
    const float x = raw_x < -32767 ? -1.0f : (float)raw_x / 32767.0f;
    const float y = raw_y < -32767 ? -1.0f : (float)raw_y / 32767.0f;
    const float distance = __builtin_sqrtf(x * x + y * y);
    *out_x = 0.0f;
    *out_y = 0.0f;
    if (distance <= PORT_MODERN_STICK_INNER)
        return 0;
    float amount = (distance - PORT_MODERN_STICK_INNER) / (1.0f - PORT_MODERN_STICK_OUTER - PORT_MODERN_STICK_INNER);
    if (amount > 1.0f)
        amount = 1.0f;
    float band = PORT_MODERN_STICK_AXIAL / amount;
    if (band > PORT_MODERN_STICK_AXIAL_LIMIT)
        band = PORT_MODERN_STICK_AXIAL_LIMIT;
    // the direction's larger part is 0.707 at least, so past the band something is always left
    float across = __builtin_fabsf(x / distance) - band;
    float up = __builtin_fabsf(y / distance) - band;
    if (across < 0.0f)
        across = 0.0f;
    if (up < 0.0f)
        up = 0.0f;
    const float scale = amount / __builtin_sqrtf(across * across + up * up);
    *out_x = (x < 0.0f ? -across : across) * scale;
    *out_y = (y < 0.0f ? -up : up) * scale;
    return 1;
}

#endif
