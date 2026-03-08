/*
 * audiod — Native macOS CoreAudio daemon
 *
 * Direct CoreAudio HAL access over a Unix domain socket.
 * No AppleScript, no SwitchAudioSource, no subprocess spawning.
 *
 * Protocol: newline-delimited JSON over Unix socket.
 *   Request:  {"cmd":"list_devices"}\n
 *   Response: {"ok":true,"devices":[...]}\n
 *
 * Build: cc -O2 -o audiod audiod.c -framework CoreAudio -framework AudioToolbox
 * Run:   ./audiod /tmp/audiod.sock
 */

#include <CoreAudio/CoreAudio.h>
#include <AudioToolbox/AudioToolbox.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/select.h>
#include <signal.h>
#include <errno.h>
#include <fcntl.h>
#include <time.h>

/* --------------------------------------------------------------------------
 * Configuration
 * -------------------------------------------------------------------------- */

#define MAX_DEVICES     64
#define MAX_CLIENTS     16
#define BUF_SIZE        8192
#define MAX_JSON        65536
#define DEFAULT_SOCK    "/tmp/audiod.sock"

/* --------------------------------------------------------------------------
 * JSON helpers (minimal, no dependencies)
 * -------------------------------------------------------------------------- */

static char json_buf[MAX_JSON];
static int json_pos;

static void json_reset(void)  { json_pos = 0; json_buf[0] = 0; }
static void json_raw(const char *s) {
    int len = (int)strlen(s);
    if (json_pos + len < MAX_JSON - 1) {
        memcpy(json_buf + json_pos, s, len);
        json_pos += len;
        json_buf[json_pos] = 0;
    }
}
static void json_str(const char *key, const char *val) {
    char escaped[2048];
    int j = 0;
    for (int i = 0; val[i] && j < (int)sizeof(escaped) - 2; i++) {
        if (val[i] == '"' || val[i] == '\\') escaped[j++] = '\\';
        escaped[j++] = val[i];
    }
    escaped[j] = 0;
    char tmp[2200];
    snprintf(tmp, sizeof(tmp), "\"%s\":\"%s\"", key, escaped);
    json_raw(tmp);
}
static void json_int(const char *key, int val) {
    char tmp[128];
    snprintf(tmp, sizeof(tmp), "\"%s\":%d", key, val);
    json_raw(tmp);
}
static void json_uint(const char *key, unsigned int val) {
    char tmp[128];
    snprintf(tmp, sizeof(tmp), "\"%s\":%u", key, val);
    json_raw(tmp);
}
static void json_float(const char *key, float val) {
    char tmp[128];
    snprintf(tmp, sizeof(tmp), "\"%s\":%.2f", key, val);
    json_raw(tmp);
}
static void json_bool(const char *key, int val) {
    char tmp[128];
    snprintf(tmp, sizeof(tmp), "\"%s\":%s", key, val ? "true" : "false");
    json_raw(tmp);
}

/* --------------------------------------------------------------------------
 * CoreAudio helpers
 * -------------------------------------------------------------------------- */

static int get_device_name(AudioDeviceID id, char *buf, int buflen)
{
    CFStringRef name = NULL;
    UInt32 size = sizeof(CFStringRef);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyDeviceNameCFString,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    OSStatus st = AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &name);
    if (st != noErr || !name) return -1;
    CFStringGetCString(name, buf, buflen, kCFStringEncodingUTF8);
    CFRelease(name);
    return 0;
}

static int get_device_uid(AudioDeviceID id, char *buf, int buflen)
{
    CFStringRef uid = NULL;
    UInt32 size = sizeof(CFStringRef);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyDeviceUID,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    OSStatus st = AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &uid);
    if (st != noErr || !uid) return -1;
    CFStringGetCString(uid, buf, buflen, kCFStringEncodingUTF8);
    CFRelease(uid);
    return 0;
}

static int get_channel_count(AudioDeviceID id, AudioObjectPropertyScope scope)
{
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyStreamConfiguration,
        scope,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    OSStatus st = AudioObjectGetPropertyDataSize(id, &addr, 0, NULL, &size);
    if (st != noErr || size == 0) return 0;

    AudioBufferList *bl = (AudioBufferList *)malloc(size);
    if (!bl) return 0;
    st = AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, bl);
    if (st != noErr) { free(bl); return 0; }

    int channels = 0;
    for (UInt32 i = 0; i < bl->mNumberBuffers; i++)
        channels += bl->mBuffers[i].mNumberChannels;
    free(bl);
    return channels;
}

static UInt32 get_transport_type(AudioDeviceID id)
{
    UInt32 transport = 0;
    UInt32 size = sizeof(transport);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyTransportType,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &transport);
    return transport;
}

static const char *transport_string(UInt32 t)
{
    switch (t) {
        case kAudioDeviceTransportTypeBuiltIn:      return "built-in";
        case kAudioDeviceTransportTypeBluetooth:     return "bluetooth";
        case kAudioDeviceTransportTypeBluetoothLE:   return "bluetooth-le";
        case kAudioDeviceTransportTypeHDMI:          return "hdmi";
        case kAudioDeviceTransportTypeDisplayPort:   return "displayport";
        case kAudioDeviceTransportTypeUSB:           return "usb";
        case kAudioDeviceTransportTypeAirPlay:       return "airplay";
        case kAudioDeviceTransportTypeVirtual:       return "virtual";
        case kAudioDeviceTransportTypeAggregate:     return "aggregate";
        default:                                     return "unknown";
    }
}

static AudioDeviceID get_default_device(AudioObjectPropertySelector sel)
{
    AudioDeviceID id = 0;
    UInt32 size = sizeof(id);
    AudioObjectPropertyAddress addr = {
        sel,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &id);
    return id;
}

static OSStatus set_default_device(AudioObjectPropertySelector sel, AudioDeviceID id)
{
    AudioObjectPropertyAddress addr = {
        sel,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    return AudioObjectSetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL,
                                       sizeof(AudioDeviceID), &id);
}

static float get_device_volume(AudioDeviceID id, AudioObjectPropertyScope scope)
{
    Float32 vol = 0;
    UInt32 size = sizeof(vol);
    AudioObjectPropertyAddress addr = {
        kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
        scope,
        kAudioObjectPropertyElementMain
    };
    /* Try virtual main volume first */
    if (AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &vol) == noErr)
        return vol;

    /* Fall back to channel 1 volume */
    addr.mSelector = kAudioDevicePropertyVolumeScalar;
    addr.mElement = 1;
    if (AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &vol) == noErr)
        return vol;

    return -1;
}

static OSStatus set_device_volume(AudioDeviceID id, AudioObjectPropertyScope scope, float vol)
{
    Float32 v = vol;
    UInt32 size = sizeof(v);
    AudioObjectPropertyAddress addr = {
        kAudioHardwareServiceDeviceProperty_VirtualMainVolume,
        scope,
        kAudioObjectPropertyElementMain
    };
    OSStatus st = AudioObjectSetPropertyData(id, &addr, 0, NULL, size, &v);
    if (st == noErr) return st;

    /* Fall back to per-channel */
    addr.mSelector = kAudioDevicePropertyVolumeScalar;
    int chans = get_channel_count(id, scope);
    for (int ch = 1; ch <= chans; ch++) {
        addr.mElement = (UInt32)ch;
        AudioObjectSetPropertyData(id, &addr, 0, NULL, size, &v);
    }
    return noErr;
}

static int get_mute(AudioDeviceID id, AudioObjectPropertyScope scope)
{
    UInt32 muted = 0;
    UInt32 size = sizeof(muted);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyMute,
        scope,
        kAudioObjectPropertyElementMain
    };
    AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &muted);
    return (int)muted;
}

static OSStatus set_mute(AudioDeviceID id, AudioObjectPropertyScope scope, int muted)
{
    UInt32 m = (UInt32)muted;
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyMute,
        scope,
        kAudioObjectPropertyElementMain
    };
    return AudioObjectSetPropertyData(id, &addr, 0, NULL, sizeof(m), &m);
}

static pid_t get_hog_mode(AudioDeviceID id)
{
    pid_t pid = -1;
    UInt32 size = sizeof(pid);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyHogMode,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &pid);
    return pid;
}

static OSStatus set_hog_mode(AudioDeviceID id, pid_t pid)
{
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyHogMode,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    return AudioObjectSetPropertyData(id, &addr, 0, NULL, sizeof(pid), &pid);
}

static float get_sample_rate(AudioDeviceID id)
{
    Float64 rate = 0;
    UInt32 size = sizeof(rate);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    AudioObjectGetPropertyData(id, &addr, 0, NULL, &size, &rate);
    return (float)rate;
}

/* --------------------------------------------------------------------------
 * Find device by name (case-insensitive substring match)
 * -------------------------------------------------------------------------- */

static AudioDeviceID find_device_by_name(const char *name)
{
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, NULL, &size) != noErr)
        return 0;

    int count = (int)(size / sizeof(AudioDeviceID));
    AudioDeviceID *ids = (AudioDeviceID *)malloc(size);
    if (!ids) return 0;
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, ids);

    AudioDeviceID found = 0;
    for (int i = 0; i < count; i++) {
        char dname[256];
        if (get_device_name(ids[i], dname, sizeof(dname)) == 0) {
            if (strcasestr(dname, name)) {
                found = ids[i];
                break;
            }
        }
    }
    free(ids);
    return found;
}

/* --------------------------------------------------------------------------
 * Command handlers
 * -------------------------------------------------------------------------- */

static void cmd_list_devices(void)
{
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, NULL, &size) != noErr) {
        json_reset();
        json_raw("{\"ok\":false,\"error\":\"Failed to enumerate devices\"}");
        return;
    }

    int count = (int)(size / sizeof(AudioDeviceID));
    AudioDeviceID *ids = (AudioDeviceID *)malloc(size);
    if (!ids) { json_reset(); json_raw("{\"ok\":false,\"error\":\"OOM\"}"); return; }
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, ids);

    AudioDeviceID def_out = get_default_device(kAudioHardwarePropertyDefaultOutputDevice);
    AudioDeviceID def_in  = get_default_device(kAudioHardwarePropertyDefaultInputDevice);

    json_reset();
    json_raw("{\"ok\":true,\"devices\":[");

    int first = 1;
    for (int i = 0; i < count; i++) {
        char name[256], uid[256];
        if (get_device_name(ids[i], name, sizeof(name)) != 0) continue;
        if (get_device_uid(ids[i], uid, sizeof(uid)) != 0) uid[0] = 0;

        int in_ch  = get_channel_count(ids[i], kAudioObjectPropertyScopeInput);
        int out_ch = get_channel_count(ids[i], kAudioObjectPropertyScopeOutput);
        UInt32 transport = get_transport_type(ids[i]);
        float rate = get_sample_rate(ids[i]);
        float vol = get_device_volume(ids[i], kAudioObjectPropertyScopeOutput);
        int muted = get_mute(ids[i], kAudioObjectPropertyScopeOutput);
        pid_t hog = get_hog_mode(ids[i]);

        if (!first) json_raw(",");
        first = 0;

        json_raw("{");
        json_uint("id", ids[i]);
        json_raw(","); json_str("uid", uid);
        json_raw(","); json_str("name", name);
        json_raw(","); json_str("transport", transport_string(transport));
        json_raw(","); json_int("input_channels", in_ch);
        json_raw(","); json_int("output_channels", out_ch);
        json_raw(","); json_float("sample_rate", rate);
        json_raw(","); json_bool("is_default_output", ids[i] == def_out);
        json_raw(","); json_bool("is_default_input", ids[i] == def_in);
        if (vol >= 0) { json_raw(","); json_float("volume", vol); }
        json_raw(","); json_bool("muted", muted);
        json_raw(","); json_int("hog_pid", (int)hog);
        json_raw("}");
    }

    json_raw("]}");
    free(ids);
}

static void cmd_set_output(const char *name)
{
    json_reset();
    AudioDeviceID id = find_device_by_name(name);
    if (!id) {
        json_raw("{\"ok\":false,\"error\":\"Device not found: ");
        json_raw(name);
        json_raw("\"}");
        return;
    }
    OSStatus st = set_default_device(kAudioHardwarePropertyDefaultOutputDevice, id);
    if (st == noErr) {
        char dname[256];
        get_device_name(id, dname, sizeof(dname));
        json_raw("{\"ok\":true,\"device\":\"");
        json_raw(dname);
        json_raw("\",\"id\":");
        char tmp[32]; snprintf(tmp, sizeof(tmp), "%u", id); json_raw(tmp);
        json_raw("}");
    } else {
        char tmp[128]; snprintf(tmp, sizeof(tmp), "{\"ok\":false,\"error\":\"CoreAudio error %d\"}", (int)st);
        json_raw(tmp);
    }
}

static void cmd_set_input(const char *name)
{
    json_reset();
    AudioDeviceID id = find_device_by_name(name);
    if (!id) {
        json_raw("{\"ok\":false,\"error\":\"Device not found: ");
        json_raw(name);
        json_raw("\"}");
        return;
    }
    OSStatus st = set_default_device(kAudioHardwarePropertyDefaultInputDevice, id);
    if (st == noErr) {
        char dname[256];
        get_device_name(id, dname, sizeof(dname));
        json_raw("{\"ok\":true,\"device\":\"");
        json_raw(dname);
        json_raw("\"}");
    } else {
        char tmp[128]; snprintf(tmp, sizeof(tmp), "{\"ok\":false,\"error\":\"CoreAudio error %d\"}", (int)st);
        json_raw(tmp);
    }
}

static void cmd_get_volume(void)
{
    json_reset();
    AudioDeviceID id = get_default_device(kAudioHardwarePropertyDefaultOutputDevice);
    float vol = get_device_volume(id, kAudioObjectPropertyScopeOutput);
    int muted = get_mute(id, kAudioObjectPropertyScopeOutput);
    char tmp[256];
    snprintf(tmp, sizeof(tmp), "{\"ok\":true,\"volume\":%.2f,\"volume_pct\":%d,\"muted\":%s}",
             vol, (int)(vol * 100), muted ? "true" : "false");
    json_raw(tmp);
}

static void cmd_set_volume(float vol)
{
    json_reset();
    AudioDeviceID id = get_default_device(kAudioHardwarePropertyDefaultOutputDevice);
    float v = vol / 100.0f; /* normalize 0-100 to 0-1 */
    if (v < 0) v = 0; if (v > 1) v = 1;
    OSStatus st = set_device_volume(id, kAudioObjectPropertyScopeOutput, v);
    if (st == noErr) {
        char tmp[128]; snprintf(tmp, sizeof(tmp), "{\"ok\":true,\"volume_pct\":%d}", (int)(v * 100));
        json_raw(tmp);
    } else {
        json_raw("{\"ok\":false,\"error\":\"Failed to set volume\"}");
    }
}

static void cmd_mute(int muted)
{
    json_reset();
    AudioDeviceID id = get_default_device(kAudioHardwarePropertyDefaultOutputDevice);
    OSStatus st = set_mute(id, kAudioObjectPropertyScopeOutput, muted);
    if (st == noErr) {
        char tmp[64]; snprintf(tmp, sizeof(tmp), "{\"ok\":true,\"muted\":%s}", muted ? "true" : "false");
        json_raw(tmp);
    } else {
        json_raw("{\"ok\":false,\"error\":\"Failed to set mute\"}");
    }
}

static void cmd_hog(const char *name, int release)
{
    json_reset();
    AudioDeviceID id = find_device_by_name(name);
    if (!id) {
        json_raw("{\"ok\":false,\"error\":\"Device not found\"}");
        return;
    }
    pid_t pid = release ? -1 : getpid();
    OSStatus st = set_hog_mode(id, pid);
    if (st == noErr) {
        char tmp[128]; snprintf(tmp, sizeof(tmp), "{\"ok\":true,\"hog_pid\":%d}", (int)pid);
        json_raw(tmp);
    } else {
        char tmp[128]; snprintf(tmp, sizeof(tmp), "{\"ok\":false,\"error\":\"Hog mode failed: %d\"}", (int)st);
        json_raw(tmp);
    }
}

static void cmd_set_device_volume(const char *name, float vol)
{
    json_reset();
    AudioDeviceID id = find_device_by_name(name);
    if (!id) {
        json_raw("{\"ok\":false,\"error\":\"Device not found\"}");
        return;
    }
    float v = vol / 100.0f;
    if (v < 0) v = 0; if (v > 1) v = 1;
    OSStatus st = set_device_volume(id, kAudioObjectPropertyScopeOutput, v);
    if (st == noErr) {
        char tmp[128]; snprintf(tmp, sizeof(tmp), "{\"ok\":true,\"volume_pct\":%d}", (int)(v * 100));
        json_raw(tmp);
    } else {
        json_raw("{\"ok\":false,\"error\":\"Failed to set volume\"}");
    }
}

static void cmd_status(void)
{
    json_reset();
    AudioDeviceID def_out = get_default_device(kAudioHardwarePropertyDefaultOutputDevice);
    AudioDeviceID def_in  = get_default_device(kAudioHardwarePropertyDefaultInputDevice);

    char out_name[256] = "none", in_name[256] = "none";
    get_device_name(def_out, out_name, sizeof(out_name));
    get_device_name(def_in, in_name, sizeof(in_name));

    float vol = get_device_volume(def_out, kAudioObjectPropertyScopeOutput);
    int muted = get_mute(def_out, kAudioObjectPropertyScopeOutput);

    json_raw("{\"ok\":true,");
    json_str("default_output", out_name);
    json_raw(","); json_uint("default_output_id", def_out);
    json_raw(","); json_str("default_input", in_name);
    json_raw(","); json_uint("default_input_id", def_in);
    json_raw(","); json_float("volume", vol);
    json_raw(","); json_int("volume_pct", (int)(vol * 100));
    json_raw(","); json_bool("muted", muted);
    json_raw("}");
}

/* --------------------------------------------------------------------------
 * Request parser (minimal JSON — expects flat objects)
 * -------------------------------------------------------------------------- */

/* Extract a string value for a key from JSON. Returns NULL if not found. */
static const char *json_get_str(const char *json, const char *key, char *out, int outlen)
{
    char pattern[128];
    snprintf(pattern, sizeof(pattern), "\"%s\":", key);
    const char *p = strstr(json, pattern);
    if (!p) return NULL;
    p += strlen(pattern);
    while (*p == ' ') p++;
    if (*p == '"') {
        p++;
        int i = 0;
        while (*p && *p != '"' && i < outlen - 1) {
            if (*p == '\\' && *(p+1)) { p++; }
            out[i++] = *p++;
        }
        out[i] = 0;
        return out;
    }
    return NULL;
}

static int json_get_float(const char *json, const char *key, float *out)
{
    char pattern[128];
    snprintf(pattern, sizeof(pattern), "\"%s\":", key);
    const char *p = strstr(json, pattern);
    if (!p) return -1;
    p += strlen(pattern);
    while (*p == ' ') p++;
    *out = strtof(p, NULL);
    return 0;
}

static int json_get_int_val(const char *json, const char *key, int *out)
{
    char pattern[128];
    snprintf(pattern, sizeof(pattern), "\"%s\":", key);
    const char *p = strstr(json, pattern);
    if (!p) return -1;
    p += strlen(pattern);
    while (*p == ' ') p++;
    if (strncmp(p, "true", 4) == 0) { *out = 1; return 0; }
    if (strncmp(p, "false", 5) == 0) { *out = 0; return 0; }
    *out = (int)strtol(p, NULL, 10);
    return 0;
}

/* --------------------------------------------------------------------------
 * Dispatch
 * -------------------------------------------------------------------------- */

static void dispatch(const char *req)
{
    char cmd[64] = {0};
    char name[256] = {0};
    float fval = 0;
    int ival = 0;

    json_get_str(req, "cmd", cmd, sizeof(cmd));

    if (strcmp(cmd, "list_devices") == 0) {
        cmd_list_devices();
    } else if (strcmp(cmd, "status") == 0) {
        cmd_status();
    } else if (strcmp(cmd, "set_output") == 0) {
        json_get_str(req, "name", name, sizeof(name));
        cmd_set_output(name);
    } else if (strcmp(cmd, "set_input") == 0) {
        json_get_str(req, "name", name, sizeof(name));
        cmd_set_input(name);
    } else if (strcmp(cmd, "get_volume") == 0) {
        cmd_get_volume();
    } else if (strcmp(cmd, "set_volume") == 0) {
        if (json_get_str(req, "device", name, sizeof(name)) && json_get_float(req, "level", &fval) == 0) {
            cmd_set_device_volume(name, fval);
        } else if (json_get_float(req, "level", &fval) == 0) {
            cmd_set_volume(fval);
        } else {
            json_reset();
            json_raw("{\"ok\":false,\"error\":\"Missing 'level' parameter\"}");
        }
    } else if (strcmp(cmd, "mute") == 0) {
        json_get_int_val(req, "muted", &ival);
        cmd_mute(ival);
    } else if (strcmp(cmd, "hog") == 0) {
        json_get_str(req, "device", name, sizeof(name));
        json_get_int_val(req, "release", &ival);
        cmd_hog(name, ival);
    } else {
        json_reset();
        json_raw("{\"ok\":false,\"error\":\"Unknown command: ");
        json_raw(cmd);
        json_raw("\"}");
    }
}

/* --------------------------------------------------------------------------
 * Socket server
 * -------------------------------------------------------------------------- */

static volatile int running = 1;
static void handle_signal(int sig) { (void)sig; running = 0; }

static void set_nonblock(int fd)
{
    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

int main(int argc, char **argv)
{
    const char *sock_path = argc > 1 ? argv[1] : DEFAULT_SOCK;

    signal(SIGINT,  handle_signal);
    signal(SIGTERM, handle_signal);
    signal(SIGPIPE, SIG_IGN);

    /* Remove stale socket */
    unlink(sock_path);

    int server_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (server_fd < 0) { perror("socket"); return 1; }

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, sock_path, sizeof(addr.sun_path) - 1);

    if (bind(server_fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind"); close(server_fd); return 1;
    }
    if (listen(server_fd, MAX_CLIENTS) < 0) {
        perror("listen"); close(server_fd); return 1;
    }

    set_nonblock(server_fd);
    fprintf(stderr, "audiod listening on %s (pid %d)\n", sock_path, getpid());

    int clients[MAX_CLIENTS];
    char client_bufs[MAX_CLIENTS][BUF_SIZE];
    int client_buf_len[MAX_CLIENTS];
    memset(clients, -1, sizeof(clients));
    memset(client_buf_len, 0, sizeof(client_buf_len));

    while (running) {
        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(server_fd, &rfds);
        int maxfd = server_fd;

        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (clients[i] >= 0) {
                FD_SET(clients[i], &rfds);
                if (clients[i] > maxfd) maxfd = clients[i];
            }
        }

        struct timeval tv = { .tv_sec = 1, .tv_usec = 0 };
        int ready = select(maxfd + 1, &rfds, NULL, NULL, &tv);
        if (ready < 0) {
            if (errno == EINTR) continue;
            perror("select");
            break;
        }

        /* Accept new connections */
        if (FD_ISSET(server_fd, &rfds)) {
            int client_fd = accept(server_fd, NULL, NULL);
            if (client_fd >= 0) {
                set_nonblock(client_fd);
                int placed = 0;
                for (int i = 0; i < MAX_CLIENTS; i++) {
                    if (clients[i] < 0) {
                        clients[i] = client_fd;
                        client_buf_len[i] = 0;
                        placed = 1;
                        break;
                    }
                }
                if (!placed) {
                    close(client_fd); /* Too many clients */
                }
            }
        }

        /* Read from clients */
        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (clients[i] < 0 || !FD_ISSET(clients[i], &rfds)) continue;

            char tmp[BUF_SIZE];
            ssize_t n = read(clients[i], tmp, sizeof(tmp) - 1);
            if (n <= 0) {
                close(clients[i]);
                clients[i] = -1;
                client_buf_len[i] = 0;
                continue;
            }
            tmp[n] = 0;

            /* Append to client buffer */
            int space = BUF_SIZE - client_buf_len[i] - 1;
            if (n > space) n = space;
            memcpy(client_bufs[i] + client_buf_len[i], tmp, n);
            client_buf_len[i] += (int)n;
            client_bufs[i][client_buf_len[i]] = 0;

            /* Process complete lines */
            char *line_start = client_bufs[i];
            char *newline;
            while ((newline = strchr(line_start, '\n')) != NULL) {
                *newline = 0;

                if (strlen(line_start) > 0) {
                    struct timespec t0, t1;
                    clock_gettime(CLOCK_MONOTONIC, &t0);

                    dispatch(line_start);

                    clock_gettime(CLOCK_MONOTONIC, &t1);
                    long us = (t1.tv_sec - t0.tv_sec) * 1000000 +
                              (t1.tv_nsec - t0.tv_nsec) / 1000;

                    /* Append timing to response */
                    int len = json_pos;
                    if (len > 1 && json_buf[len-1] == '}') {
                        json_pos = len - 1;
                        char tbuf[64];
                        snprintf(tbuf, sizeof(tbuf), ",\"_us\":%ld}", us);
                        json_raw(tbuf);
                    }

                    json_raw("\n");

                    /* Send response */
                    ssize_t w = write(clients[i], json_buf, json_pos);
                    (void)w;

                    fprintf(stderr, "[%ldus] %s -> %.*s",
                            us, line_start,
                            json_pos > 120 ? 120 : json_pos, json_buf);
                }

                line_start = newline + 1;
            }

            /* Shift remaining data */
            int remain = client_buf_len[i] - (int)(line_start - client_bufs[i]);
            if (remain > 0)
                memmove(client_bufs[i], line_start, remain);
            client_buf_len[i] = remain;
            client_bufs[i][remain] = 0;
        }
    }

    fprintf(stderr, "audiod shutting down\n");
    for (int i = 0; i < MAX_CLIENTS; i++)
        if (clients[i] >= 0) close(clients[i]);
    close(server_fd);
    unlink(sock_path);
    return 0;
}
