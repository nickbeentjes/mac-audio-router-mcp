/*
 * json.h - minimal JSON output builder and flat-object parser for audiod.
 *
 * Output: a growable buffer with correct string escaping. If an allocation
 * fails the buffer is marked failed (see jbuf_ok) instead of being silently
 * truncated.
 *
 * Input: a strict parser for one flat JSON object whose values are strings,
 * numbers, booleans or null. Nested objects and arrays are rejected. Keys are
 * only ever matched as keys, never inside string values.
 */
#ifndef AUDIOD_JSON_H
#define AUDIOD_JSON_H

#include <stddef.h>

/* ---- Output ------------------------------------------------------------ */

/* Upper bound on a single response; exceeding it marks the buffer failed. */
#define JBUF_MAX_BYTES ((size_t)16 * 1024 * 1024)

struct jbuf {
    char *data; /* always NUL-terminated when non-NULL */
    size_t len;
    size_t cap;
    int failed;
};

void jbuf_init(struct jbuf *b);
void jbuf_free(struct jbuf *b);
void jbuf_reset(struct jbuf *b);
/* True if every append so far succeeded. */
int jbuf_ok(const struct jbuf *b);

/* Append bytes verbatim (caller guarantees they are valid JSON syntax). */
void jbuf_raw(struct jbuf *b, const char *s);
void jbuf_raw_n(struct jbuf *b, const char *s, size_t n);

/*
 * Append a quoted JSON string. Escapes quotes, backslashes and control
 * characters; bytes that are not valid UTF-8 are replaced with U+FFFD so the
 * output is always valid JSON regardless of the input.
 */
void jbuf_string(struct jbuf *b, const char *s);
void jbuf_string_n(struct jbuf *b, const char *s, size_t n);

/* "key":value helpers. Keys are escaped like any other string. */
void jbuf_kv_string(struct jbuf *b, const char *key, const char *val);
void jbuf_kv_int(struct jbuf *b, const char *key, long long val);
void jbuf_kv_uint(struct jbuf *b, const char *key, unsigned long long val);
/* Non-finite values are written as null. */
void jbuf_kv_double(struct jbuf *b, const char *key, double val, int decimals);
void jbuf_kv_bool(struct jbuf *b, const char *key, int val);
void jbuf_kv_null(struct jbuf *b, const char *key);

/* ---- Input ------------------------------------------------------------- */

#define JSON_MAX_FIELDS 16
#define JSON_MAX_KEY 32    /* including the terminating NUL */
#define JSON_MAX_STRING 1024 /* including the terminating NUL */

enum json_type { JSON_STRING, JSON_NUMBER, JSON_BOOL, JSON_NULL };

struct json_field {
    char key[JSON_MAX_KEY];
    enum json_type type;
    char str[JSON_MAX_STRING]; /* valid when type == JSON_STRING */
    double num;                /* valid when type == JSON_NUMBER */
    int boolean;               /* valid when type == JSON_BOOL */
};

struct json_object {
    size_t count;
    struct json_field fields[JSON_MAX_FIELDS];
};

/*
 * Parse exactly one flat JSON object from text[0..len).
 * Returns 0 on success. On failure returns -1 and, if errmsg is not NULL,
 * points *errmsg at a static description of the problem.
 */
int json_parse_flat(const char *text, size_t len, struct json_object *out,
                    const char **errmsg);

/* Look up a field by exact key. Returns NULL if absent. */
const struct json_field *json_find(const struct json_object *obj,
                                   const char *key);

#endif /* AUDIOD_JSON_H */
