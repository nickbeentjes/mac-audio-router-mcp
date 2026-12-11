/*
 * dispatch.h - request handling for audiod, independent of CoreAudio.
 *
 * The dispatcher parses one request line, validates it, and calls into an
 * audio_backend. The real backend lives in coreaudio_backend.c; the tests use
 * a mock so that request handling can be exercised without touching the
 * system's audio configuration.
 */
#ifndef AUDIOD_DISPATCH_H
#define AUDIOD_DISPATCH_H

#include <stddef.h>
#include <stdint.h>

#include "json.h"

#define AUDIOD_VERSION "0.2.0"
#define AUDIO_NAME_MAX 256

enum audio_direction { AUDIO_OUTPUT = 0, AUDIO_INPUT = 1 };

struct audio_device {
    uint32_t id;
    char uid[AUDIO_NAME_MAX];
    char name[AUDIO_NAME_MAX];
    const char *transport; /* static string */
    int input_channels;
    int output_channels;
    double sample_rate;
    int has_volume; /* output volume is readable */
    double volume;  /* 0.0 - 1.0, valid when has_volume */
    int muted;
    int hog_pid;    /* -1 when no process holds exclusive access */
};

/*
 * Backend operations. Functions returning int32_t return 0 on success or a
 * non-zero platform status code (an OSStatus for the CoreAudio backend).
 */
struct audio_backend {
    void *ctx;
    /* Allocates *out with malloc; the caller frees it. Returns 0 on success. */
    int (*list_devices)(void *ctx, struct audio_device **out, size_t *count);
    /* Returns 0 if there is no default device. */
    uint32_t (*get_default)(void *ctx, enum audio_direction dir);
    int32_t (*set_default)(void *ctx, enum audio_direction dir, uint32_t id);
    int32_t (*set_volume)(void *ctx, uint32_t id, double volume);
    int32_t (*set_mute)(void *ctx, uint32_t id, int muted);
    /* Take (release == 0) or give up (release != 0) exclusive access. */
    int32_t (*set_hog)(void *ctx, uint32_t id, int release);
};

enum device_match { DEVICE_MATCH_OK, DEVICE_MATCH_NONE, DEVICE_MATCH_AMBIGUOUS };

#define DEVICE_NEED_OUTPUT 1
#define DEVICE_NEED_INPUT 2

/*
 * Find a device by name among devices[0..count).
 *
 * An exact, ASCII-case-insensitive name match wins. Otherwise the name is
 * treated as a case-insensitive substring and must select exactly one device.
 * `need` restricts candidates to devices with output and/or input channels.
 * An empty name never matches.
 */
enum device_match find_device(const struct audio_device *devices, size_t count,
                              const char *name, int need, size_t *index);

/*
 * Handle one request and write exactly one JSON object (no trailing newline)
 * to `out`. `out` is reset first. If `out` runs out of memory it is left in
 * the failed state; the caller must check jbuf_ok().
 */
void dispatch_request(const struct audio_backend *backend, const char *line,
                      size_t len, struct jbuf *out);

/* Write a {"ok":false,"error":...} object to `out` (which is reset first). */
void dispatch_error(struct jbuf *out, const char *message);

#endif /* AUDIOD_DISPATCH_H */
