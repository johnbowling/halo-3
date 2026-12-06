#ifndef SOUND_SOUND_VOLUME_SETTINGS_H
#define SOUND_SOUND_VOLUME_SETTINGS_H

// PC: the volume settings ([audio] master_volume, music_volume, dialogue_volume, effects_volume, interface_volume;
// live: Start Menu > Settings > Audio). Halo 3 has none: on the console the TV's volume was the only one.
//
// Every sound the game plays reaches XAudio through the mix master (sound_xaudio_xenon_mix_master.cpp), which sets
// its source voice's volume from the sound's gain each update. The setting's factor for the sound's class
// (port_config_sound_class_gain: the master volume times music's, dialogue's, the interface's or the effects') goes
// on that volume, so a change is heard at once, on sounds already playing too. Movies (Bink: the intro, the credits)
// play outside the sound manager; bink_playback.cpp puts the master volume on theirs. Voice chat has its own volume,
// applied by the voice engine (port/sdk/xhv/xhv_engine.cpp).

#if !defined(_XBOX) || defined(__clang__)
#include <math.h>

extern "C" float __cdecl port_config_sound_class_gain(int sound_class); // 0 .. 1

static inline float sound_volume_setting_gain(int sound_class)
{
    return port_config_sound_class_gain(sound_class);
}

// A movie's sound at the master volume, as a Bink volume level (0 .. 1 of 32768): the Bink driver plays a level
// raised to the power 5/3 (bink_xaudio.cpp), so the level is the gain to the power 3/5.
static inline float sound_volume_setting_movie_level(void)
{
    const float gain = port_config_sound_class_gain(-1);
    return gain > 0.0f ? (float)pow((double)gain, 0.6) : 0.0f;
}
#else
static inline float sound_volume_setting_gain(int sound_class) { return 1.0f; }
static inline float sound_volume_setting_movie_level(void) { return 1.0f; }
#endif

#endif // SOUND_SOUND_VOLUME_SETTINGS_H
