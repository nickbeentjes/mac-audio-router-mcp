/*
 * json.c - see json.h.
 */
#include "json.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* --------------------------------------------------------------------------
 * UTF-8
 * -------------------------------------------------------------------------- */

static int is_cont(unsigned char c)
{
    return (c & 0xC0) == 0x80;
}

/*
 * Length (1-4) of the well-formed UTF-8 sequence starting at s, or 0 if the
 * bytes at s are not well-formed (overlong forms, surrogates and code points
 * above U+10FFFF are rejected, per RFC 3629).
 */
static size_t utf8_sequence_length(const unsigned char *s, size_t n)
{
    if (n == 0) return 0;
    unsigned char c = s[0];
    if (c < 0x80) return 1;
    if (c >= 0xC2 && c <= 0xDF) {
        return (n >= 2 && is_cont(s[1])) ? 2 : 0;
    }
    if (c >= 0xE0 && c <= 0xEF) {
        if (n < 3 || !is_cont(s[1]) || !is_cont(s[2])) return 0;
        if (c == 0xE0 && s[1] < 0xA0) return 0; /* overlong */
        if (c == 0xED && s[1] > 0x9F) return 0; /* surrogate */
        return 3;
    }
    if (c >= 0xF0 && c <= 0xF4) {
        if (n < 4 || !is_cont(s[1]) || !is_cont(s[2]) || !is_cont(s[3])) return 0;
        if (c == 0xF0 && s[1] < 0x90) return 0; /* overlong */
        if (c == 0xF4 && s[1] > 0x8F) return 0; /* > U+10FFFF */
        return 4;
    }
    return 0;
}

/* --------------------------------------------------------------------------
 * Output buffer
 * -------------------------------------------------------------------------- */

void jbuf_init(struct jbuf *b)
{
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
    b->failed = 0;
}

void jbuf_free(struct jbuf *b)
{
    free(b->data);
    jbuf_init(b);
}

void jbuf_reset(struct jbuf *b)
{
    b->len = 0;
    b->failed = 0;
    if (b->data) b->data[0] = '\0';
}

int jbuf_ok(const struct jbuf *b)
{
    return !b->failed;
}

/* Make room for `extra` more bytes plus a terminating NUL. */
static int jbuf_reserve(struct jbuf *b, size_t extra)
{
    if (b->failed) return -1;
    if (extra >= JBUF_MAX_BYTES || b->len + extra + 1 > JBUF_MAX_BYTES) {
        b->failed = 1;
        return -1;
    }
    size_t need = b->len + extra + 1;
    if (need <= b->cap) return 0;

    size_t cap = b->cap ? b->cap : 256;
    while (cap < need) cap *= 2;
    char *p = realloc(b->data, cap);
    if (!p) {
        b->failed = 1;
        return -1;
    }
    b->data = p;
    b->cap = cap;
    return 0;
}

void jbuf_raw_n(struct jbuf *b, const char *s, size_t n)
{
    if (jbuf_reserve(b, n) != 0) return;
    memcpy(b->data + b->len, s, n);
    b->len += n;
    b->data[b->len] = '\0';
}

void jbuf_raw(struct jbuf *b, const char *s)
{
    jbuf_raw_n(b, s, strlen(s));
}

void jbuf_string_n(struct jbuf *b, const char *s, size_t n)
{
    const unsigned char *u = (const unsigned char *)s;
    size_t i = 0;

    jbuf_raw_n(b, "\"", 1);
    while (i < n) {
        unsigned char c = u[i];
        char esc[8];

        if (c == '"') {
            jbuf_raw_n(b, "\\\"", 2);
            i++;
        } else if (c == '\\') {
            jbuf_raw_n(b, "\\\\", 2);
            i++;
        } else if (c == '\n') {
            jbuf_raw_n(b, "\\n", 2);
            i++;
        } else if (c == '\r') {
            jbuf_raw_n(b, "\\r", 2);
            i++;
        } else if (c == '\t') {
            jbuf_raw_n(b, "\\t", 2);
            i++;
        } else if (c < 0x20 || c == 0x7F) {
            snprintf(esc, sizeof(esc), "\\u%04x", (unsigned)c);
            jbuf_raw_n(b, esc, 6);
            i++;
        } else if (c < 0x80) {
            jbuf_raw_n(b, (const char *)&u[i], 1);
            i++;
        } else {
            size_t seq = utf8_sequence_length(u + i, n - i);
            if (seq == 0) {
                jbuf_raw_n(b, "\\ufffd", 6);
                i++;
            } else {
                jbuf_raw_n(b, (const char *)&u[i], seq);
                i += seq;
            }
        }
    }
    jbuf_raw_n(b, "\"", 1);
}

void jbuf_string(struct jbuf *b, const char *s)
{
    jbuf_string_n(b, s, strlen(s));
}

static void jbuf_key(struct jbuf *b, const char *key)
{
    jbuf_string(b, key);
    jbuf_raw_n(b, ":", 1);
}

void jbuf_kv_string(struct jbuf *b, const char *key, const char *val)
{
    jbuf_key(b, key);
    jbuf_string(b, val);
}

void jbuf_kv_int(struct jbuf *b, const char *key, long long val)
{
    char tmp[32];
    int n = snprintf(tmp, sizeof(tmp), "%lld", val);
    jbuf_key(b, key);
    if (n > 0) jbuf_raw_n(b, tmp, (size_t)n);
}

void jbuf_kv_uint(struct jbuf *b, const char *key, unsigned long long val)
{
    char tmp[32];
    int n = snprintf(tmp, sizeof(tmp), "%llu", val);
    jbuf_key(b, key);
    if (n > 0) jbuf_raw_n(b, tmp, (size_t)n);
}

void jbuf_kv_double(struct jbuf *b, const char *key, double val, int decimals)
{
    char tmp[64];
    jbuf_key(b, key);
    if (!isfinite(val) || fabs(val) > 1e15) {
        jbuf_raw_n(b, "null", 4);
        return;
    }
    if (decimals < 0) decimals = 0;
    if (decimals > 9) decimals = 9;
    int n = snprintf(tmp, sizeof(tmp), "%.*f", decimals, val);
    if (n > 0 && (size_t)n < sizeof(tmp)) {
        jbuf_raw_n(b, tmp, (size_t)n);
    } else {
        jbuf_raw_n(b, "null", 4);
    }
}

void jbuf_kv_bool(struct jbuf *b, const char *key, int val)
{
    jbuf_key(b, key);
    jbuf_raw(b, val ? "true" : "false");
}

void jbuf_kv_null(struct jbuf *b, const char *key)
{
    jbuf_key(b, key);
    jbuf_raw_n(b, "null", 4);
}

/* --------------------------------------------------------------------------
 * Parser
 * -------------------------------------------------------------------------- */

struct parser {
    const unsigned char *p;
    const unsigned char *end;
    const char *err;
};

static int fail(struct parser *ps, const char *msg)
{
    if (!ps->err) ps->err = msg;
    return -1;
}

static void skip_ws(struct parser *ps)
{
    while (ps->p < ps->end &&
           (*ps->p == ' ' || *ps->p == '\t' || *ps->p == '\r' || *ps->p == '\n')) {
        ps->p++;
    }
}

static int hex_value(unsigned char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* Parse the XXXX of a \uXXXX escape. */
static int parse_hex4(struct parser *ps, unsigned *out)
{
    unsigned v = 0;
    if (ps->end - ps->p < 4) return fail(ps, "truncated \\u escape");
    for (int i = 0; i < 4; i++) {
        int h = hex_value(ps->p[i]);
        if (h < 0) return fail(ps, "invalid \\u escape");
        v = (v << 4) | (unsigned)h;
    }
    ps->p += 4;
    *out = v;
    return 0;
}

static size_t encode_utf8(unsigned cp, unsigned char out[4])
{
    if (cp < 0x80) {
        out[0] = (unsigned char)cp;
        return 1;
    }
    if (cp < 0x800) {
        out[0] = (unsigned char)(0xC0 | (cp >> 6));
        out[1] = (unsigned char)(0x80 | (cp & 0x3F));
        return 2;
    }
    if (cp < 0x10000) {
        out[0] = (unsigned char)(0xE0 | (cp >> 12));
        out[1] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
        out[2] = (unsigned char)(0x80 | (cp & 0x3F));
        return 3;
    }
    out[0] = (unsigned char)(0xF0 | (cp >> 18));
    out[1] = (unsigned char)(0x80 | ((cp >> 12) & 0x3F));
    out[2] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
    out[3] = (unsigned char)(0x80 | (cp & 0x3F));
    return 4;
}

/*
 * Parse a JSON string at ps->p (which must point at the opening quote) into
 * out[0..outsz), NUL-terminated. Strings that do not fit are an error, never
 * truncated.
 */
static int parse_string(struct parser *ps, char *out, size_t outsz)
{
    size_t len = 0;

    if (ps->p >= ps->end || *ps->p != '"') return fail(ps, "expected string");
    ps->p++;

    for (;;) {
        unsigned char buf[4];
        size_t n;

        if (ps->p >= ps->end) return fail(ps, "unterminated string");
        unsigned char c = *ps->p;

        if (c == '"') {
            ps->p++;
            break;
        }
        if (c < 0x20) return fail(ps, "unescaped control character in string");

        if (c == '\\') {
            ps->p++;
            if (ps->p >= ps->end) return fail(ps, "unterminated string");
            unsigned char e = *ps->p++;
            n = 1;
            switch (e) {
            case '"': buf[0] = '"'; break;
            case '\\': buf[0] = '\\'; break;
            case '/': buf[0] = '/'; break;
            case 'b': buf[0] = '\b'; break;
            case 'f': buf[0] = '\f'; break;
            case 'n': buf[0] = '\n'; break;
            case 'r': buf[0] = '\r'; break;
            case 't': buf[0] = '\t'; break;
            case 'u': {
                unsigned cp;
                if (parse_hex4(ps, &cp) != 0) return -1;
                if (cp >= 0xDC00 && cp <= 0xDFFF) {
                    return fail(ps, "unpaired surrogate in \\u escape");
                }
                if (cp >= 0xD800 && cp <= 0xDBFF) {
                    unsigned lo;
                    if (ps->end - ps->p < 2 || ps->p[0] != '\\' || ps->p[1] != 'u') {
                        return fail(ps, "unpaired surrogate in \\u escape");
                    }
                    ps->p += 2;
                    if (parse_hex4(ps, &lo) != 0) return -1;
                    if (lo < 0xDC00 || lo > 0xDFFF) {
                        return fail(ps, "unpaired surrogate in \\u escape");
                    }
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                }
                if (cp == 0) return fail(ps, "NUL character in string");
                n = encode_utf8(cp, buf);
                break;
            }
            default:
                return fail(ps, "invalid escape sequence");
            }
        } else {
            n = utf8_sequence_length(ps->p, (size_t)(ps->end - ps->p));
            if (n == 0) return fail(ps, "invalid UTF-8 in string");
            memcpy(buf, ps->p, n);
            ps->p += n;
        }

        if (len + n >= outsz) return fail(ps, "string too long");
        memcpy(out + len, buf, n);
        len += n;
    }

    out[len] = '\0';
    return 0;
}

static int is_digit(unsigned char c)
{
    return c >= '0' && c <= '9';
}

/* Parse a number using the JSON grammar (no hex, no leading '+', no NaN). */
static int parse_number(struct parser *ps, double *out)
{
    const unsigned char *start = ps->p;
    char tmp[64];

    if (ps->p < ps->end && *ps->p == '-') ps->p++;
    if (ps->p >= ps->end || !is_digit(*ps->p)) return fail(ps, "invalid number");
    if (*ps->p == '0') {
        ps->p++;
    } else {
        while (ps->p < ps->end && is_digit(*ps->p)) ps->p++;
    }
    if (ps->p < ps->end && *ps->p == '.') {
        ps->p++;
        if (ps->p >= ps->end || !is_digit(*ps->p)) return fail(ps, "invalid number");
        while (ps->p < ps->end && is_digit(*ps->p)) ps->p++;
    }
    if (ps->p < ps->end && (*ps->p == 'e' || *ps->p == 'E')) {
        ps->p++;
        if (ps->p < ps->end && (*ps->p == '+' || *ps->p == '-')) ps->p++;
        if (ps->p >= ps->end || !is_digit(*ps->p)) return fail(ps, "invalid number");
        while (ps->p < ps->end && is_digit(*ps->p)) ps->p++;
    }

    size_t n = (size_t)(ps->p - start);
    if (n >= sizeof(tmp)) return fail(ps, "number too long");
    memcpy(tmp, start, n);
    tmp[n] = '\0';

    double v = strtod(tmp, NULL);
    if (!isfinite(v)) return fail(ps, "number out of range");
    *out = v;
    return 0;
}

static int match_literal(struct parser *ps, const char *lit)
{
    size_t n = strlen(lit);
    if ((size_t)(ps->end - ps->p) < n || memcmp(ps->p, lit, n) != 0) return 0;
    ps->p += n;
    return 1;
}

static int parse_value(struct parser *ps, struct json_field *f)
{
    if (ps->p >= ps->end) return fail(ps, "expected value");
    unsigned char c = *ps->p;

    if (c == '"') {
        f->type = JSON_STRING;
        return parse_string(ps, f->str, sizeof(f->str));
    }
    if (c == '{' || c == '[') {
        return fail(ps, "nested objects and arrays are not supported");
    }
    if (c == '-' || is_digit(c)) {
        f->type = JSON_NUMBER;
        return parse_number(ps, &f->num);
    }
    if (match_literal(ps, "true")) {
        f->type = JSON_BOOL;
        f->boolean = 1;
        return 0;
    }
    if (match_literal(ps, "false")) {
        f->type = JSON_BOOL;
        f->boolean = 0;
        return 0;
    }
    if (match_literal(ps, "null")) {
        f->type = JSON_NULL;
        return 0;
    }
    return fail(ps, "invalid value");
}

const struct json_field *json_find(const struct json_object *obj, const char *key)
{
    for (size_t i = 0; i < obj->count; i++) {
        if (strcmp(obj->fields[i].key, key) == 0) return &obj->fields[i];
    }
    return NULL;
}

static int parse_object(struct parser *ps, struct json_object *out)
{
    skip_ws(ps);
    if (ps->p >= ps->end || *ps->p != '{') return fail(ps, "expected a JSON object");
    ps->p++;

    skip_ws(ps);
    if (ps->p < ps->end && *ps->p == '}') {
        ps->p++;
    } else {
        for (;;) {
            if (out->count >= JSON_MAX_FIELDS) return fail(ps, "too many fields");
            struct json_field *f = &out->fields[out->count];
            memset(f, 0, sizeof(*f));

            skip_ws(ps);
            if (ps->p >= ps->end || *ps->p != '"') return fail(ps, "expected string key");
            if (parse_string(ps, f->key, sizeof(f->key)) != 0) {
                /* Report over-long keys distinctly from over-long values. */
                if (ps->err && strcmp(ps->err, "string too long") == 0) {
                    ps->err = "key too long";
                }
                return -1;
            }
            if (json_find(out, f->key)) return fail(ps, "duplicate key");

            skip_ws(ps);
            if (ps->p >= ps->end || *ps->p != ':') return fail(ps, "expected ':' after key");
            ps->p++;

            skip_ws(ps);
            if (parse_value(ps, f) != 0) return -1;
            out->count++;

            skip_ws(ps);
            if (ps->p >= ps->end) return fail(ps, "unterminated object");
            if (*ps->p == ',') {
                ps->p++;
                continue;
            }
            if (*ps->p == '}') {
                ps->p++;
                break;
            }
            return fail(ps, "expected ',' or '}'");
        }
    }

    skip_ws(ps);
    if (ps->p != ps->end) return fail(ps, "unexpected data after object");
    return 0;
}

int json_parse_flat(const char *text, size_t len, struct json_object *out,
                    const char **errmsg)
{
    struct parser ps;
    ps.p = (const unsigned char *)text;
    ps.end = ps.p + len;
    ps.err = NULL;

    out->count = 0;
    int rc = parse_object(&ps, out);
    if (rc != 0) {
        out->count = 0;
        if (errmsg) *errmsg = ps.err ? ps.err : "invalid JSON";
    }
    return rc;
}
