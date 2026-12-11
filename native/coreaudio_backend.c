/*
 * coreaudio_backend.c - audio_backend implemented on the CoreAudio HAL.
 *
 * Every function here is a thin wrapper around AudioObject property calls.
 * Request parsing, validation and device-name matching live in dispatch.c.
 */
#include "coreaudio_backend.h"

#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/*
 * 'vmvc': the "virtual main volume" property, which is what the system volume
 * slider controls. The named constant for it
 * (kAudioHardwareServiceDeviceProperty_VirtualMainVolume) lives in
 * AudioToolbox; using the four-char code directly avoids linking that
 * framework for a single enum value.
 */
#define PROPERTY_VIRTUAL_MAIN_VOLUME ((AudioObjectPropertySelector)0x766D7663)

static AudioObjectPropertyAddress address(AudioObjectPropertySelector selector,
                                          AudioObjectPropertyScope scope,
                                          AudioObjectPropertyElement element)
{
    AudioObjectPropertyAddress a = { selector, scope, element };
    return a;
}

static int get_string_property(AudioDeviceID id, AudioObjectPropertySelector selector,
                               char *buf, size_t buflen)
{
    CFStringRef value = NULL;
    UInt32 size = sizeof(value);
    AudioObjectPropertyAddress addr =
        address(selector, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain);

    buf[0] = '\0';
    if (AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &value) != noErr || !value) {
        return -1;
    }
    Boolean ok = CFStringGetCString(value, buf, (CFIndex)buflen, kCFStringEncodingUTF8);
    CFRelease(value);
    if (!ok) {
        buf[0] = '\0';
        return -1;
    }
    return 0;
}

static int get_channel_count(AudioDeviceID id, AudioObjectPropertyScope scope)
{
    AudioObjectPropertyAddress addr = address(kAudioDevicePropertyStreamConfiguration, scope,
                                              kAudioObjectPropertyElementMain);
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(id, &addr, 0, NULL, &size) != noErr || size == 0) {
        return 0;
    }

    AudioBufferList *list = malloc(size);
    if (!list) return 0;
    if (AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, list) != noErr) {
        free(list);
        return 0;
    }

    int channels = 0;
    for (UInt32 i = 0; i < list->mNumberBuffers; i++) {
        channels += (int)list->mBuffers[i].mNumberChannels;
    }
    free(list);
    return channels;
}

static const char *transport_string(AudioDeviceID id)
{
    UInt32 transport = 0;
    UInt32 size = sizeof(transport);
    AudioObjectPropertyAddress addr =
        address(kAudioDevicePropertyTransportType, kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain);
    if (AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &transport) != noErr) {
        return "unknown";
    }
    switch (transport) {
    case kAudioDeviceTransportTypeBuiltIn: return "built-in";
    case kAudioDeviceTransportTypeBluetooth: return "bluetooth";
    case kAudioDeviceTransportTypeBluetoothLE: return "bluetooth-le";
    case kAudioDeviceTransportTypeHDMI: return "hdmi";
    case kAudioDeviceTransportTypeDisplayPort: return "displayport";
    case kAudioDeviceTransportTypeUSB: return "usb";
    case kAudioDeviceTransportTypeAirPlay: return "airplay";
    case kAudioDeviceTransportTypeVirtual: return "virtual";
    case kAudioDeviceTransportTypeAggregate: return "aggregate";
    default: return "unknown";
    }
}

/* Read the output volume (0.0-1.0). Returns 0 on success. */
static int get_output_volume(AudioDeviceID id, double *out)
{
    Float32 vol = 0;
    UInt32 size = sizeof(vol);
    AudioObjectPropertyAddress addr =
        address(PROPERTY_VIRTUAL_MAIN_VOLUME, kAudioObjectPropertyScopeOutput,
                kAudioObjectPropertyElementMain);

    if (AudioObjectHasProperty(id, &addr) &&
        AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &vol) == noErr) {
        *out = (double)vol;
        return 0;
    }

    /* Fall back to the first channel's scalar volume. */
    addr.mSelector = kAudioDevicePropertyVolumeScalar;
    addr.mElement = 1;
    size = sizeof(vol);
    if (AudioObjectHasProperty(id, &addr) &&
        AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &vol) == noErr) {
        *out = (double)vol;
        return 0;
    }
    return -1;
}

static int get_output_mute(AudioDeviceID id)
{
    UInt32 muted = 0;
    UInt32 size = sizeof(muted);
    AudioObjectPropertyAddress addr =
        address(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput,
                kAudioObjectPropertyElementMain);
    if (!AudioObjectHasProperty(id, &addr) ||
        AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &muted) != noErr) {
        return 0;
    }
    return muted != 0;
}

static int get_hog_pid(AudioDeviceID id)
{
    pid_t pid = -1;
    UInt32 size = sizeof(pid);
    AudioObjectPropertyAddress addr =
        address(kAudioDevicePropertyHogMode, kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain);
    if (AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &pid) != noErr) return -1;
    return (int)pid;
}

static double get_sample_rate(AudioDeviceID id)
{
    Float64 rate = 0;
    UInt32 size = sizeof(rate);
    AudioObjectPropertyAddress addr =
        address(kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain);
    if (AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &rate) != noErr) return 0;
    return (double)rate;
}

/* --------------------------------------------------------------------------
 * audio_backend operations
 * -------------------------------------------------------------------------- */

static int ca_list_devices(void *ctx, struct audio_device **out, size_t *count)
{
    (void)ctx;
    AudioObjectPropertyAddress addr =
        address(kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain);
    UInt32 size = 0;

    *out = NULL;
    *count = 0;

    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, NULL, &size) != noErr) {
        return -1;
    }
    if (size == 0) return 0;

    AudioDeviceID *ids = malloc(size);
    if (!ids) return -1;
    /* `size` is updated to the number of bytes actually written. */
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, ids) != noErr) {
        free(ids);
        return -1;
    }
    size_t n = size / sizeof(AudioDeviceID);
    if (n == 0) {
        free(ids);
        return 0;
    }

    struct audio_device *devices = calloc(n, sizeof(*devices));
    if (!devices) {
        free(ids);
        return -1;
    }

    size_t used = 0;
    for (size_t i = 0; i < n; i++) {
        struct audio_device *d = &devices[used];
        /* A device can disappear mid-enumeration; skip it if it has no name. */
        if (get_string_property(ids[i], kAudioDevicePropertyDeviceNameCFString, d->name,
                                sizeof(d->name)) != 0) {
            continue;
        }
        (void)get_string_property(ids[i], kAudioDevicePropertyDeviceUID, d->uid, sizeof(d->uid));
        d->id = ids[i];
        d->transport = transport_string(ids[i]);
        d->input_channels = get_channel_count(ids[i], kAudioObjectPropertyScopeInput);
        d->output_channels = get_channel_count(ids[i], kAudioObjectPropertyScopeOutput);
        d->sample_rate = get_sample_rate(ids[i]);
        d->has_volume = get_output_volume(ids[i], &d->volume) == 0;
        d->muted = get_output_mute(ids[i]);
        d->hog_pid = get_hog_pid(ids[i]);
        used++;
    }
    free(ids);

    *out = devices;
    *count = used;
    return 0;
}

static AudioObjectPropertySelector default_selector(enum audio_direction dir)
{
    return dir == AUDIO_OUTPUT ? kAudioHardwarePropertyDefaultOutputDevice
                               : kAudioHardwarePropertyDefaultInputDevice;
}

static uint32_t ca_get_default(void *ctx, enum audio_direction dir)
{
    (void)ctx;
    AudioDeviceID id = kAudioObjectUnknown;
    UInt32 size = sizeof(id);
    AudioObjectPropertyAddress addr =
        address(default_selector(dir), kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &id) != noErr) {
        return 0;
    }
    return id;
}

static int32_t ca_set_default(void *ctx, enum audio_direction dir, uint32_t id)
{
    (void)ctx;
    AudioDeviceID dev = id;
    AudioObjectPropertyAddress addr =
        address(default_selector(dir), kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain);
    return AudioObjectSetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, sizeof(dev), &dev);
}

static int32_t ca_set_volume(void *ctx, uint32_t id, double volume)
{
    (void)ctx;
    Float32 v = (Float32)volume;
    AudioObjectPropertyAddress addr =
        address(PROPERTY_VIRTUAL_MAIN_VOLUME, kAudioObjectPropertyScopeOutput,
                kAudioObjectPropertyElementMain);

    if (AudioObjectHasProperty(id, &addr) &&
        AudioObjectSetPropertyData(id, &addr, 0, NULL, sizeof(v), &v) == noErr) {
        return noErr;
    }

    /*
     * Fall back to setting each output channel. Succeeds only if at least one
     * channel accepted the value; otherwise the last error is reported.
     */
    OSStatus last = kAudioHardwareUnknownPropertyError;
    int succeeded = 0;
    int channels = get_channel_count(id, kAudioObjectPropertyScopeOutput);
    addr.mSelector = kAudioDevicePropertyVolumeScalar;
    for (int ch = 1; ch <= channels; ch++) {
        addr.mElement = (AudioObjectPropertyElement)ch;
        if (!AudioObjectHasProperty(id, &addr)) continue;
        OSStatus st = AudioObjectSetPropertyData(id, &addr, 0, NULL, sizeof(v), &v);
        if (st == noErr) {
            succeeded++;
        } else {
            last = st;
        }
    }
    return succeeded > 0 ? noErr : last;
}

static int32_t ca_set_mute(void *ctx, uint32_t id, int muted)
{
    (void)ctx;
    UInt32 m = muted ? 1 : 0;
    AudioObjectPropertyAddress addr =
        address(kAudioDevicePropertyMute, kAudioObjectPropertyScopeOutput,
                kAudioObjectPropertyElementMain);
    if (!AudioObjectHasProperty(id, &addr)) return kAudioHardwareUnknownPropertyError;
    return AudioObjectSetPropertyData(id, &addr, 0, NULL, sizeof(m), &m);
}

static int32_t ca_set_hog(void *ctx, uint32_t id, int release)
{
    (void)ctx;
    pid_t pid = release ? -1 : getpid();
    AudioObjectPropertyAddress addr =
        address(kAudioDevicePropertyHogMode, kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain);
    return AudioObjectSetPropertyData(id, &addr, 0, NULL, sizeof(pid), &pid);
}

const struct audio_backend *coreaudio_backend(void)
{
    static const struct audio_backend backend = {
        .ctx = NULL,
        .list_devices = ca_list_devices,
        .get_default = ca_get_default,
        .set_default = ca_set_default,
        .set_volume = ca_set_volume,
        .set_mute = ca_set_mute,
        .set_hog = ca_set_hog,
    };
    return &backend;
}
