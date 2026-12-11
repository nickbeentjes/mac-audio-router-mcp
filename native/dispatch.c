/*
 * dispatch.c - see dispatch.h.
 */
#include "dispatch.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* --------------------------------------------------------------------------
 * Replies
 * -------------------------------------------------------------------------- */

void dispatch_error(struct jbuf *out, const char *message)
{
    jbuf_reset(out);
    jbuf_raw(out, "{\"ok\":false,");
    jbuf_kv_string(out, "error", message);
    jbuf_raw(out, "}");
}

/* Error with a caller-supplied detail, e.g. "Device not found: <name>". */
static void reply_error_detail(struct jbuf *out, const char *message, const char *detail)
{
    /* Both parts are bounded (detail by JSON_MAX_STRING), so this cannot truncate. */
    char buf[JSON_MAX_STRING + 128];
    snprintf(buf, sizeof(buf), "%s: %s", message, detail);
    dispatch_error(out, buf);
}

/* Error carrying the backend's numeric status code. */
static void reply_backend_error(struct jbuf *out, const char *message, int32_t status)
{
    jbuf_reset(out);
    jbuf_raw(out, "{\"ok\":false,");
    jbuf_kv_string(out, "error", message);
    jbuf_raw(out, ",");
    jbuf_kv_int(out, "code", status);
    jbuf_raw(out, "}");
}

/* --------------------------------------------------------------------------
 * Device lookup
 * -------------------------------------------------------------------------- */

static char ascii_lower(char c)
{
    return (c >= 'A' && c <= 'Z') ? (char)(c - 'A' + 'a') : c;
}

static int equals_ignore_case(const char *a, const char *b)
{
    while (*a && *b) {
        if (ascii_lower(*a) != ascii_lower(*b)) return 0;
        a++;
        b++;
    }
    return *a == '\0' && *b == '\0';
}

static int contains_ignore_case(const char *haystack, const char *needle)
{
    size_t hl = strlen(haystack);
    size_t nl = strlen(needle);
    if (nl == 0 || nl > hl) return 0;
    for (size_t i = 0; i + nl <= hl; i++) {
        size_t j = 0;
        while (j < nl && ascii_lower(haystack[i + j]) == ascii_lower(needle[j])) j++;
        if (j == nl) return 1;
    }
    return 0;
}

static int device_eligible(const struct audio_device *d, int need)
{
    if ((need & DEVICE_NEED_OUTPUT) && d->output_channels <= 0) return 0;
    if ((need & DEVICE_NEED_INPUT) && d->input_channels <= 0) return 0;
    return 1;
}

enum device_match find_device(const struct audio_device *devices, size_t count,
                              const char *name, int need, size_t *index)
{
    size_t hits = 0;
    size_t hit = 0;

    if (!name || name[0] == '\0') return DEVICE_MATCH_NONE;

    for (size_t i = 0; i < count; i++) {
        if (!device_eligible(&devices[i], need)) continue;
        if (equals_ignore_case(devices[i].name, name)) {
            hits++;
            hit = i;
        }
    }
    if (hits == 0) {
        for (size_t i = 0; i < count; i++) {
            if (!device_eligible(&devices[i], need)) continue;
            if (contains_ignore_case(devices[i].name, name)) {
                hits++;
                hit = i;
            }
        }
    }

    if (hits == 0) return DEVICE_MATCH_NONE;
    if (hits > 1) return DEVICE_MATCH_AMBIGUOUS;
    if (index) *index = hit;
    return DEVICE_MATCH_OK;
}

/* --------------------------------------------------------------------------
 * Request field access
 * -------------------------------------------------------------------------- */

/*
 * Fetch a required, non-empty string field. On failure writes an error reply
 * and returns NULL.
 */
static const char *require_string(const struct json_object *req, const char *key,
                                  struct jbuf *out)
{
    char msg[96];
    const struct json_field *f = json_find(req, key);
    if (!f) {
        snprintf(msg, sizeof(msg), "Missing '%s' parameter", key);
        dispatch_error(out, msg);
        return NULL;
    }
    if (f->type != JSON_STRING) {
        snprintf(msg, sizeof(msg), "'%s' must be a string", key);
        dispatch_error(out, msg);
        return NULL;
    }
    if (f->str[0] == '\0') {
        snprintf(msg, sizeof(msg), "'%s' must not be empty", key);
        dispatch_error(out, msg);
        return NULL;
    }
    return f->str;
}

/* Fetch the required 'level' field (0-100) as a 0.0-1.0 scalar. */
static int require_level(const struct json_object *req, struct jbuf *out, double *scalar)
{
    const struct json_field *f = json_find(req, "level");
    if (!f) {
        dispatch_error(out, "Missing 'level' parameter");
        return -1;
    }
    if (f->type != JSON_NUMBER || f->num < 0.0 || f->num > 100.0) {
        dispatch_error(out, "'level' must be a number between 0 and 100");
        return -1;
    }
    *scalar = f->num / 100.0;
    return 0;
}

static int volume_percent(double scalar)
{
    return (int)lround(scalar * 100.0);
}

/* --------------------------------------------------------------------------
 * Device list handling
 * -------------------------------------------------------------------------- */

struct device_list {
    struct audio_device *items;
    size_t count;
};

static int load_devices(const struct audio_backend *be, struct device_list *list,
                        struct jbuf *out)
{
    list->items = NULL;
    list->count = 0;
    if (be->list_devices(be->ctx, &list->items, &list->count) != 0) {
        list->items = NULL;
        list->count = 0;
        dispatch_error(out, "Failed to enumerate audio devices");
        return -1;
    }
    return 0;
}

static const struct audio_device *device_by_id(const struct device_list *list, uint32_t id)
{
    if (id == 0) return NULL;
    for (size_t i = 0; i < list->count; i++) {
        if (list->items[i].id == id) return &list->items[i];
    }
    return NULL;
}

/*
 * Resolve the device named by request field `key`. On failure writes an error
 * reply and returns NULL. The returned pointer is into `list`.
 */
static const struct audio_device *resolve_device(const struct json_object *req,
                                                 const char *key, int need,
                                                 const struct device_list *list,
                                                 struct jbuf *out)
{
    size_t idx = 0;
    const char *name = require_string(req, key, out);
    if (!name) return NULL;

    switch (find_device(list->items, list->count, name, need, &idx)) {
    case DEVICE_MATCH_OK:
        return &list->items[idx];
    case DEVICE_MATCH_AMBIGUOUS:
        reply_error_detail(out, "Device name matches more than one device", name);
        return NULL;
    case DEVICE_MATCH_NONE:
    default:
        reply_error_detail(out, "Device not found", name);
        return NULL;
    }
}

/* --------------------------------------------------------------------------
 * Commands
 * -------------------------------------------------------------------------- */

static void cmd_ping(struct jbuf *out)
{
    jbuf_reset(out);
    jbuf_raw(out, "{\"ok\":true,");
    jbuf_kv_string(out, "version", AUDIOD_VERSION);
    jbuf_raw(out, ",");
    jbuf_kv_int(out, "pid", (long long)getpid());
    jbuf_raw(out, "}");
}

static void cmd_list_devices(const struct audio_backend *be, struct jbuf *out)
{
    struct device_list list;
    if (load_devices(be, &list, out) != 0) return;

    uint32_t def_out = be->get_default(be->ctx, AUDIO_OUTPUT);
    uint32_t def_in = be->get_default(be->ctx, AUDIO_INPUT);

    jbuf_reset(out);
    jbuf_raw(out, "{\"ok\":true,\"devices\":[");
    for (size_t i = 0; i < list.count; i++) {
        const struct audio_device *d = &list.items[i];
        if (i > 0) jbuf_raw(out, ",");
        jbuf_raw(out, "{");
        jbuf_kv_uint(out, "id", d->id);
        jbuf_raw(out, ",");
        jbuf_kv_string(out, "uid", d->uid);
        jbuf_raw(out, ",");
        jbuf_kv_string(out, "name", d->name);
        jbuf_raw(out, ",");
        jbuf_kv_string(out, "transport", d->transport ? d->transport : "unknown");
        jbuf_raw(out, ",");
        jbuf_kv_int(out, "input_channels", d->input_channels);
        jbuf_raw(out, ",");
        jbuf_kv_int(out, "output_channels", d->output_channels);
        jbuf_raw(out, ",");
        jbuf_kv_double(out, "sample_rate", d->sample_rate, 1);
        jbuf_raw(out, ",");
        jbuf_kv_bool(out, "is_default_output", d->id != 0 && d->id == def_out);
        jbuf_raw(out, ",");
        jbuf_kv_bool(out, "is_default_input", d->id != 0 && d->id == def_in);
        jbuf_raw(out, ",");
        if (d->has_volume) {
            jbuf_kv_double(out, "volume", d->volume, 2);
        } else {
            jbuf_kv_null(out, "volume");
        }
        jbuf_raw(out, ",");
        jbuf_kv_bool(out, "muted", d->muted);
        jbuf_raw(out, ",");
        jbuf_kv_int(out, "hog_pid", d->hog_pid);
        jbuf_raw(out, "}");
    }
    jbuf_raw(out, "]}");
    free(list.items);
}

static void write_default_device(struct jbuf *out, const char *name_key, const char *id_key,
                                 const struct audio_device *d)
{
    if (d) {
        jbuf_kv_string(out, name_key, d->name);
        jbuf_raw(out, ",");
        jbuf_kv_uint(out, id_key, d->id);
    } else {
        jbuf_kv_null(out, name_key);
        jbuf_raw(out, ",");
        jbuf_kv_null(out, id_key);
    }
}

static void write_volume_fields(struct jbuf *out, const struct audio_device *d)
{
    if (d && d->has_volume) {
        jbuf_kv_double(out, "volume", d->volume, 2);
        jbuf_raw(out, ",");
        jbuf_kv_int(out, "volume_pct", volume_percent(d->volume));
    } else {
        jbuf_kv_null(out, "volume");
        jbuf_raw(out, ",");
        jbuf_kv_null(out, "volume_pct");
    }
    jbuf_raw(out, ",");
    jbuf_kv_bool(out, "muted", d ? d->muted : 0);
}

static void cmd_status(const struct audio_backend *be, struct jbuf *out)
{
    struct device_list list;
    if (load_devices(be, &list, out) != 0) return;

    const struct audio_device *def_out =
        device_by_id(&list, be->get_default(be->ctx, AUDIO_OUTPUT));
    const struct audio_device *def_in =
        device_by_id(&list, be->get_default(be->ctx, AUDIO_INPUT));

    jbuf_reset(out);
    jbuf_raw(out, "{\"ok\":true,");
    write_default_device(out, "default_output", "default_output_id", def_out);
    jbuf_raw(out, ",");
    write_default_device(out, "default_input", "default_input_id", def_in);
    jbuf_raw(out, ",");
    write_volume_fields(out, def_out);
    jbuf_raw(out, "}");
    free(list.items);
}

static void cmd_get_volume(const struct audio_backend *be, struct jbuf *out)
{
    struct device_list list;
    if (load_devices(be, &list, out) != 0) return;

    const struct audio_device *d =
        device_by_id(&list, be->get_default(be->ctx, AUDIO_OUTPUT));
    if (!d) {
        dispatch_error(out, "No default output device");
    } else if (!d->has_volume) {
        reply_error_detail(out, "Device has no readable volume control", d->name);
    } else {
        jbuf_reset(out);
        jbuf_raw(out, "{\"ok\":true,");
        jbuf_kv_string(out, "device", d->name);
        jbuf_raw(out, ",");
        write_volume_fields(out, d);
        jbuf_raw(out, "}");
    }
    free(list.items);
}

static void cmd_set_default(const struct audio_backend *be, const struct json_object *req,
                            enum audio_direction dir, struct jbuf *out)
{
    struct device_list list;
    if (!require_string(req, "name", out)) return;
    if (load_devices(be, &list, out) != 0) return;

    int need = dir == AUDIO_OUTPUT ? DEVICE_NEED_OUTPUT : DEVICE_NEED_INPUT;
    const struct audio_device *d = resolve_device(req, "name", need, &list, out);
    if (d) {
        int32_t st = be->set_default(be->ctx, dir, d->id);
        if (st != 0) {
            reply_backend_error(out, "Failed to set default device", st);
        } else {
            jbuf_reset(out);
            jbuf_raw(out, "{\"ok\":true,");
            jbuf_kv_string(out, "device", d->name);
            jbuf_raw(out, ",");
            jbuf_kv_uint(out, "id", d->id);
            jbuf_raw(out, "}");
        }
    }
    free(list.items);
}

static void cmd_set_volume(const struct audio_backend *be, const struct json_object *req,
                           struct jbuf *out)
{
    struct device_list list;
    double scalar = 0.0;
    const struct audio_device *d;
    const struct json_field *device_field = json_find(req, "device");

    if (require_level(req, out, &scalar) != 0) return;
    /* A present-but-invalid 'device' is an error, never "use the default". */
    if (device_field && !require_string(req, "device", out)) return;
    if (load_devices(be, &list, out) != 0) return;

    if (device_field) {
        d = resolve_device(req, "device", DEVICE_NEED_OUTPUT, &list, out);
    } else {
        d = device_by_id(&list, be->get_default(be->ctx, AUDIO_OUTPUT));
        if (!d) dispatch_error(out, "No default output device");
    }

    if (d) {
        int32_t st = be->set_volume(be->ctx, d->id, scalar);
        if (st != 0) {
            reply_backend_error(out, "Failed to set volume", st);
        } else {
            jbuf_reset(out);
            jbuf_raw(out, "{\"ok\":true,");
            jbuf_kv_string(out, "device", d->name);
            jbuf_raw(out, ",");
            jbuf_kv_int(out, "volume_pct", volume_percent(scalar));
            jbuf_raw(out, "}");
        }
    }
    free(list.items);
}

static void cmd_mute(const struct audio_backend *be, const struct json_object *req,
                     struct jbuf *out)
{
    struct device_list list;
    const struct json_field *f = json_find(req, "muted");
    if (!f) {
        dispatch_error(out, "Missing 'muted' parameter");
        return;
    }
    if (f->type != JSON_BOOL) {
        dispatch_error(out, "'muted' must be true or false");
        return;
    }
    if (load_devices(be, &list, out) != 0) return;

    const struct audio_device *d =
        device_by_id(&list, be->get_default(be->ctx, AUDIO_OUTPUT));
    if (!d) {
        dispatch_error(out, "No default output device");
    } else {
        int32_t st = be->set_mute(be->ctx, d->id, f->boolean);
        if (st != 0) {
            reply_backend_error(out, "Failed to set mute", st);
        } else {
            jbuf_reset(out);
            jbuf_raw(out, "{\"ok\":true,");
            jbuf_kv_string(out, "device", d->name);
            jbuf_raw(out, ",");
            jbuf_kv_bool(out, "muted", f->boolean);
            jbuf_raw(out, "}");
        }
    }
    free(list.items);
}

static void reply_hog(struct jbuf *out, const struct audio_device *d, int hog_pid)
{
    jbuf_reset(out);
    jbuf_raw(out, "{\"ok\":true,");
    jbuf_kv_string(out, "device", d->name);
    jbuf_raw(out, ",");
    jbuf_kv_int(out, "hog_pid", hog_pid);
    jbuf_raw(out, "}");
}

static void cmd_hog(const struct audio_backend *be, const struct json_object *req,
                    struct jbuf *out)
{
    struct device_list list;
    int release = 0;
    int self = (int)getpid();
    const struct json_field *rel = json_find(req, "release");

    if (!require_string(req, "device", out)) return;
    if (rel) {
        if (rel->type != JSON_BOOL) {
            dispatch_error(out, "'release' must be true or false");
            return;
        }
        release = rel->boolean;
    }
    if (load_devices(be, &list, out) != 0) return;

    const struct audio_device *d = resolve_device(req, "device", 0, &list, out);
    if (d) {
        int owner = d->hog_pid;
        if (owner != -1 && owner != self) {
            char msg[96];
            snprintf(msg, sizeof(msg), "Device is held exclusively by another process (pid %d)",
                     owner);
            dispatch_error(out, msg);
        } else if (release && owner == -1) {
            reply_hog(out, d, -1); /* nothing to release */
        } else if (!release && owner == self) {
            reply_hog(out, d, self); /* already held */
        } else {
            int32_t st = be->set_hog(be->ctx, d->id, release);
            if (st != 0) {
                reply_backend_error(out, "Failed to change exclusive access", st);
            } else {
                reply_hog(out, d, release ? -1 : self);
            }
        }
    }
    free(list.items);
}

/* --------------------------------------------------------------------------
 * Entry point
 * -------------------------------------------------------------------------- */

void dispatch_request(const struct audio_backend *be, const char *line, size_t len,
                      struct jbuf *out)
{
    struct json_object req;
    const char *err = NULL;

    jbuf_reset(out);

    if (json_parse_flat(line, len, &req, &err) != 0) {
        reply_error_detail(out, "Invalid request", err);
        return;
    }

    const char *cmd = require_string(&req, "cmd", out);
    if (!cmd) return;

    if (strcmp(cmd, "ping") == 0) {
        cmd_ping(out);
    } else if (strcmp(cmd, "list_devices") == 0) {
        cmd_list_devices(be, out);
    } else if (strcmp(cmd, "status") == 0) {
        cmd_status(be, out);
    } else if (strcmp(cmd, "get_volume") == 0) {
        cmd_get_volume(be, out);
    } else if (strcmp(cmd, "set_output") == 0) {
        cmd_set_default(be, &req, AUDIO_OUTPUT, out);
    } else if (strcmp(cmd, "set_input") == 0) {
        cmd_set_default(be, &req, AUDIO_INPUT, out);
    } else if (strcmp(cmd, "set_volume") == 0) {
        cmd_set_volume(be, &req, out);
    } else if (strcmp(cmd, "mute") == 0) {
        cmd_mute(be, &req, out);
    } else if (strcmp(cmd, "hog") == 0) {
        cmd_hog(be, &req, out);
    } else {
        reply_error_detail(out, "Unknown command", cmd);
    }
}
