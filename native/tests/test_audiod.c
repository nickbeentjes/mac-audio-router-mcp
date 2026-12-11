/*
 * Unit tests for the portable parts of audiod: JSON output escaping, the
 * flat-object request parser, line framing, device matching and the request
 * dispatcher. The dispatcher runs against a mock backend, so nothing here
 * touches CoreAudio or changes any system state.
 *
 * Build and run with `make test` (or `make test-asan` for sanitizers).
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "dispatch.h"
#include "json.h"
#include "linebuf.h"

/* --------------------------------------------------------------------------
 * Tiny test harness
 * -------------------------------------------------------------------------- */

static int checks_run;
static int checks_failed;

#define CHECK(cond)                                                          \
    do {                                                                     \
        checks_run++;                                                        \
        if (!(cond)) {                                                       \
            checks_failed++;                                                 \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);  \
        }                                                                    \
    } while (0)

#define CHECK_STR(actual, expected)                                          \
    do {                                                                     \
        const char *a_ = (actual);                                           \
        const char *e_ = (expected);                                         \
        checks_run++;                                                        \
        if (!a_ || strcmp(a_, e_) != 0) {                                    \
            checks_failed++;                                                 \
            fprintf(stderr, "FAIL %s:%d:\n  expected: %s\n  actual:   %s\n", \
                    __FILE__, __LINE__, e_, a_ ? a_ : "(null)");             \
        }                                                                    \
    } while (0)

/* --------------------------------------------------------------------------
 * Independent JSON syntax checker (full grammar, including nesting), used to
 * prove that every response the daemon can produce is well-formed.
 * -------------------------------------------------------------------------- */

struct cursor {
    const unsigned char *p;
    const unsigned char *end;
};

static void v_ws(struct cursor *c)
{
    while (c->p < c->end && (*c->p == ' ' || *c->p == '\t' || *c->p == '\n' || *c->p == '\r')) {
        c->p++;
    }
}

static int v_value(struct cursor *c, int depth);

static int v_string(struct cursor *c)
{
    if (c->p >= c->end || *c->p != '"') return 0;
    c->p++;
    while (c->p < c->end) {
        unsigned char ch = *c->p++;
        if (ch == '"') return 1;
        if (ch < 0x20) return 0;
        if (ch == '\\') {
            if (c->p >= c->end) return 0;
            unsigned char e = *c->p++;
            if (e == 'u') {
                for (int i = 0; i < 4; i++) {
                    if (c->p >= c->end) return 0;
                    unsigned char h = *c->p++;
                    int is_hex = (h >= '0' && h <= '9') || (h >= 'a' && h <= 'f') ||
                                 (h >= 'A' && h <= 'F');
                    if (!is_hex) return 0;
                }
            } else if (!strchr("\"\\/bfnrt", e)) {
                return 0;
            }
        }
    }
    return 0;
}

static int v_number(struct cursor *c)
{
    const unsigned char *start = c->p;
    if (c->p < c->end && *c->p == '-') c->p++;
    const unsigned char *digits = c->p;
    while (c->p < c->end && *c->p >= '0' && *c->p <= '9') c->p++;
    if (c->p == digits) return 0;
    if (c->p < c->end && *c->p == '.') {
        c->p++;
        digits = c->p;
        while (c->p < c->end && *c->p >= '0' && *c->p <= '9') c->p++;
        if (c->p == digits) return 0;
    }
    return c->p > start;
}

static int v_literal(struct cursor *c, const char *lit)
{
    size_t n = strlen(lit);
    if ((size_t)(c->end - c->p) < n || memcmp(c->p, lit, n) != 0) return 0;
    c->p += n;
    return 1;
}

static int v_value(struct cursor *c, int depth)
{
    if (depth > 8) return 0;
    v_ws(c);
    if (c->p >= c->end) return 0;
    if (*c->p == '"') return v_string(c);
    if (*c->p == '{' || *c->p == '[') {
        unsigned char open = *c->p++;
        unsigned char close = open == '{' ? '}' : ']';
        v_ws(c);
        if (c->p < c->end && *c->p == close) {
            c->p++;
            return 1;
        }
        for (;;) {
            if (open == '{') {
                v_ws(c);
                if (!v_string(c)) return 0;
                v_ws(c);
                if (c->p >= c->end || *c->p++ != ':') return 0;
            }
            if (!v_value(c, depth + 1)) return 0;
            v_ws(c);
            if (c->p >= c->end) return 0;
            if (*c->p == ',') {
                c->p++;
                continue;
            }
            if (*c->p == close) {
                c->p++;
                return 1;
            }
            return 0;
        }
    }
    if (v_literal(c, "true") || v_literal(c, "false") || v_literal(c, "null")) return 1;
    return v_number(c);
}

/* True if text[0..len) is exactly one well-formed JSON object. */
static int is_valid_json_object(const char *text, size_t len)
{
    struct cursor c;
    c.p = (const unsigned char *)text;
    c.end = c.p + len;
    v_ws(&c);
    if (c.p >= c.end || *c.p != '{') return 0;
    if (!v_value(&c, 0)) return 0;
    v_ws(&c);
    return c.p == c.end;
}

/* --------------------------------------------------------------------------
 * Mock backend
 * -------------------------------------------------------------------------- */

#define MOCK_MAX_DEVICES 8

struct mock {
    struct audio_device devices[MOCK_MAX_DEVICES];
    size_t count;
    uint32_t default_output;
    uint32_t default_input;
    int list_fails;
    int32_t set_status; /* returned by every set_* call */

    int set_default_calls;
    int set_volume_calls;
    int set_mute_calls;
    int set_hog_calls;
    uint32_t last_id;
    enum audio_direction last_dir;
    double last_volume;
    int last_flag;
};

static int mock_list(void *ctx, struct audio_device **out, size_t *count)
{
    struct mock *m = ctx;
    if (m->list_fails) return -1;
    *count = m->count;
    *out = NULL;
    if (m->count == 0) return 0;
    *out = malloc(m->count * sizeof(**out));
    if (!*out) return -1;
    memcpy(*out, m->devices, m->count * sizeof(**out));
    return 0;
}

static uint32_t mock_get_default(void *ctx, enum audio_direction dir)
{
    struct mock *m = ctx;
    return dir == AUDIO_OUTPUT ? m->default_output : m->default_input;
}

static int32_t mock_set_default(void *ctx, enum audio_direction dir, uint32_t id)
{
    struct mock *m = ctx;
    m->set_default_calls++;
    m->last_dir = dir;
    m->last_id = id;
    return m->set_status;
}

static int32_t mock_set_volume(void *ctx, uint32_t id, double volume)
{
    struct mock *m = ctx;
    m->set_volume_calls++;
    m->last_id = id;
    m->last_volume = volume;
    return m->set_status;
}

static int32_t mock_set_mute(void *ctx, uint32_t id, int muted)
{
    struct mock *m = ctx;
    m->set_mute_calls++;
    m->last_id = id;
    m->last_flag = muted;
    return m->set_status;
}

static int32_t mock_set_hog(void *ctx, uint32_t id, int release)
{
    struct mock *m = ctx;
    m->set_hog_calls++;
    m->last_id = id;
    m->last_flag = release;
    return m->set_status;
}

static int mock_mutations(const struct mock *m)
{
    return m->set_default_calls + m->set_volume_calls + m->set_mute_calls + m->set_hog_calls;
}

static void mock_add(struct mock *m, uint32_t id, const char *name, int in_ch, int out_ch,
                     int has_volume)
{
    struct audio_device *d = &m->devices[m->count++];
    memset(d, 0, sizeof(*d));
    d->id = id;
    snprintf(d->name, sizeof(d->name), "%s", name);
    snprintf(d->uid, sizeof(d->uid), "uid-%u", (unsigned)id);
    d->transport = "built-in";
    d->input_channels = in_ch;
    d->output_channels = out_ch;
    d->sample_rate = 48000.0;
    d->has_volume = has_volume;
    d->volume = 0.5;
    d->hog_pid = -1;
}

/* Four devices: two outputs, one mic, one output without volume control. */
static void mock_init(struct mock *m, struct audio_backend *be)
{
    memset(m, 0, sizeof(*m));
    mock_add(m, 10, "Living Room Speaker", 0, 2, 1);
    mock_add(m, 11, "Office TV", 0, 2, 0);
    mock_add(m, 12, "Desk Microphone", 1, 0, 0);
    mock_add(m, 13, "Office Speaker", 0, 2, 1);
    m->default_output = 10;
    m->default_input = 12;

    be->ctx = m;
    be->list_devices = mock_list;
    be->get_default = mock_get_default;
    be->set_default = mock_set_default;
    be->set_volume = mock_set_volume;
    be->set_mute = mock_set_mute;
    be->set_hog = mock_set_hog;
}

/* Dispatch a NUL-terminated request and check the reply is valid JSON. */
static const char *run(const struct audio_backend *be, struct jbuf *out, const char *req)
{
    dispatch_request(be, req, strlen(req), out);
    CHECK(jbuf_ok(out));
    CHECK(is_valid_json_object(out->data, out->len));
    return out->data;
}

/* The "error" string of a failed reply, decoded by our own parser. */
static const char *error_of(const struct jbuf *out, struct json_object *scratch)
{
    if (json_parse_flat(out->data, out->len, scratch, NULL) != 0) return NULL;
    const struct json_field *ok = json_find(scratch, "ok");
    const struct json_field *err = json_find(scratch, "error");
    if (!ok || ok->type != JSON_BOOL || ok->boolean) return NULL;
    if (!err || err->type != JSON_STRING) return NULL;
    return err->str;
}

/* --------------------------------------------------------------------------
 * Tests: output escaping
 * -------------------------------------------------------------------------- */

static void test_escaping(void)
{
    struct jbuf b;
    jbuf_init(&b);

    jbuf_string(&b, "plain");
    CHECK_STR(b.data, "\"plain\"");

    jbuf_reset(&b);
    jbuf_string(&b, "say \"hi\" \\ there");
    CHECK_STR(b.data, "\"say \\\"hi\\\" \\\\ there\"");

    jbuf_reset(&b);
    jbuf_string(&b, "a\nb\rc\td\x01" "e\x1f" "f\x7f");
    CHECK_STR(b.data, "\"a\\nb\\rc\\td\\u0001e\\u001ff\\u007f\"");

    /* Valid multi-byte UTF-8 passes through untouched. */
    jbuf_reset(&b);
    jbuf_string(&b, "caf\xc3\xa9 \xe2\x99\xaa \xf0\x9f\x94\x8a");
    CHECK_STR(b.data, "\"caf\xc3\xa9 \xe2\x99\xaa \xf0\x9f\x94\x8a\"");

    /* Invalid UTF-8 (stray continuation, truncated sequence, overlong, surrogate). */
    jbuf_reset(&b);
    jbuf_string(&b, "x\x80y\xc3");
    CHECK_STR(b.data, "\"x\\ufffdy\\ufffd\"");
    jbuf_reset(&b);
    jbuf_string(&b, "\xc0\xaf");
    CHECK_STR(b.data, "\"\\ufffd\\ufffd\"");
    jbuf_reset(&b);
    jbuf_string(&b, "\xed\xa0\x80");
    CHECK_STR(b.data, "\"\\ufffd\\ufffd\\ufffd\"");

    /* Embedded NUL via the length-taking variant. */
    jbuf_reset(&b);
    jbuf_string_n(&b, "a\0b", 3);
    CHECK_STR(b.data, "\"a\\u0000b\"");

    jbuf_reset(&b);
    jbuf_raw(&b, "{");
    jbuf_kv_string(&b, "k\"ey", "v");
    jbuf_raw(&b, ",");
    jbuf_kv_int(&b, "i", -42);
    jbuf_raw(&b, ",");
    jbuf_kv_uint(&b, "u", 4294967295ULL);
    jbuf_raw(&b, ",");
    jbuf_kv_double(&b, "d", 0.456, 2);
    jbuf_raw(&b, ",");
    jbuf_kv_double(&b, "nan", 0.0 / 0.0, 2);
    jbuf_raw(&b, ",");
    jbuf_kv_bool(&b, "t", 1);
    jbuf_raw(&b, ",");
    jbuf_kv_null(&b, "n");
    jbuf_raw(&b, "}");
    CHECK_STR(b.data,
              "{\"k\\\"ey\":\"v\",\"i\":-42,\"u\":4294967295,\"d\":0.46,\"nan\":null,"
              "\"t\":true,\"n\":null}");

    jbuf_free(&b);
}

/* Output far beyond the old fixed 64 KB buffer must arrive complete. */
static void test_no_truncation(void)
{
    struct jbuf b;
    size_t n = 300000;
    char *big = malloc(n + 1);
    CHECK(big != NULL);
    if (!big) return;
    memset(big, '"', n); /* worst case: every byte doubles */
    big[n] = '\0';

    jbuf_init(&b);
    jbuf_string(&b, big);
    CHECK(jbuf_ok(&b));
    CHECK(b.len == 2 * n + 2);
    CHECK(b.data[b.len] == '\0');
    CHECK(b.data[b.len - 1] == '"' && b.data[b.len - 2] == '"' && b.data[b.len - 3] == '\\');

    /* Past the hard cap the buffer reports failure instead of truncating. */
    jbuf_reset(&b);
    for (size_t i = 0; i < JBUF_MAX_BYTES / n + 2 && jbuf_ok(&b); i++) jbuf_raw_n(&b, big, n);
    CHECK(!jbuf_ok(&b));
    CHECK(b.len < JBUF_MAX_BYTES);
    jbuf_reset(&b);
    CHECK(jbuf_ok(&b) && b.len == 0);

    jbuf_free(&b);
    free(big);
}

/* --------------------------------------------------------------------------
 * Tests: parser
 * -------------------------------------------------------------------------- */

static int parses(const char *text, struct json_object *obj)
{
    return json_parse_flat(text, strlen(text), obj, NULL) == 0;
}

static const char *parse_error(const char *text)
{
    static struct json_object obj;
    const char *err = NULL;
    if (json_parse_flat(text, strlen(text), &obj, &err) == 0) return "(parsed OK)";
    return err;
}

static void test_parser_accepts(void)
{
    static struct json_object o;
    const struct json_field *f;

    CHECK(parses("{}", &o) && o.count == 0);
    CHECK(parses("  { }  ", &o) && o.count == 0);

    CHECK(parses("{\"cmd\":\"set_volume\",\"level\":42.5,\"flag\":true,\"off\":false,"
                 "\"nothing\":null}", &o));
    CHECK(o.count == 5);
    f = json_find(&o, "cmd");
    CHECK(f && f->type == JSON_STRING && strcmp(f->str, "set_volume") == 0);
    f = json_find(&o, "level");
    CHECK(f && f->type == JSON_NUMBER && f->num == 42.5);
    f = json_find(&o, "flag");
    CHECK(f && f->type == JSON_BOOL && f->boolean == 1);
    f = json_find(&o, "off");
    CHECK(f && f->type == JSON_BOOL && f->boolean == 0);
    f = json_find(&o, "nothing");
    CHECK(f && f->type == JSON_NULL);
    CHECK(json_find(&o, "missing") == NULL);
    CHECK(json_find(&o, "cm") == NULL);

    CHECK(parses(" {\t\"a\" :\n-1.5e2 , \"b\":0 }\r\n", &o));
    f = json_find(&o, "a");
    CHECK(f && f->num == -150.0);

    /* Escapes, including a surrogate pair. */
    CHECK(parses("{\"s\":\"q\\\" b\\\\ s\\/ \\b\\f\\n\\r\\t \\u00e9 \\ud83d\\udd0a\"}", &o));
    f = json_find(&o, "s");
    CHECK(f && strcmp(f->str, "q\" b\\ s/ \b\f\n\r\t \xc3\xa9 \xf0\x9f\x94\x8a") == 0);

    /*
     * The old strstr-based parser matched `"cmd":` anywhere in the line, so a
     * key spelled out inside a string value could hijack the request.
     */
    CHECK(parses("{\"note\":\"\\\"cmd\\\":\\\"hog\\\"\",\"cmd\":\"ping\"}", &o));
    f = json_find(&o, "cmd");
    CHECK(f && strcmp(f->str, "ping") == 0);
    CHECK(parses("{\"name\":\"x\\\",\\\"release\\\":true\"}", &o));
    CHECK(o.count == 1 && json_find(&o, "release") == NULL);
}

static void test_parser_rejects(void)
{
    static struct json_object o;
    char buf[JSON_MAX_STRING + 64];

    CHECK_STR(parse_error(""), "expected a JSON object");
    CHECK_STR(parse_error("   "), "expected a JSON object");
    CHECK_STR(parse_error("[]"), "expected a JSON object");
    CHECK_STR(parse_error("\"cmd\""), "expected a JSON object");
    CHECK_STR(parse_error("{"), "expected string key");
    CHECK_STR(parse_error("{\"a\""), "expected ':' after key");
    CHECK_STR(parse_error("{\"a\":"), "expected value");
    CHECK_STR(parse_error("{\"a\":1"), "unterminated object");
    CHECK_STR(parse_error("{\"a\":1,}"), "expected string key");
    CHECK_STR(parse_error("{\"a\":1 \"b\":2}"), "expected ',' or '}'");
    CHECK_STR(parse_error("{a:1}"), "expected string key");
    CHECK_STR(parse_error("{\"a\":1}{\"b\":2}"), "unexpected data after object");
    CHECK_STR(parse_error("{\"a\":1} x"), "unexpected data after object");
    CHECK_STR(parse_error("{\"a\":{\"b\":1}}"), "nested objects and arrays are not supported");
    CHECK_STR(parse_error("{\"a\":[1]}"), "nested objects and arrays are not supported");
    CHECK_STR(parse_error("{\"a\":1,\"a\":2}"), "duplicate key");
    CHECK_STR(parse_error("{\"a\":\"x}"), "unterminated string");
    CHECK_STR(parse_error("{\"a\":\"x\\"), "unterminated string");
    CHECK_STR(parse_error("{\"a\":\"line\nbreak\"}"), "unescaped control character in string");
    CHECK_STR(parse_error("{\"a\":\"\\x41\"}"), "invalid escape sequence");
    CHECK_STR(parse_error("{\"a\":\"\\u12"), "truncated \\u escape");
    CHECK_STR(parse_error("{\"a\":\"\\u12zz\"}"), "invalid \\u escape");
    CHECK_STR(parse_error("{\"a\":\"\\ud83d\"}"), "unpaired surrogate in \\u escape");
    CHECK_STR(parse_error("{\"a\":\"\\ud83dx\"}"), "unpaired surrogate in \\u escape");
    CHECK_STR(parse_error("{\"a\":\"\\ud83d\\u0041\"}"), "unpaired surrogate in \\u escape");
    CHECK_STR(parse_error("{\"a\":\"\\udd0a\"}"), "unpaired surrogate in \\u escape");
    CHECK_STR(parse_error("{\"a\":\"\\u0000\"}"), "NUL character in string");
    CHECK_STR(parse_error("{\"a\":\"\xff\"}"), "invalid UTF-8 in string");
    CHECK_STR(parse_error("{\"a\":\"\xc3\"}"), "invalid UTF-8 in string");
    CHECK_STR(parse_error("{\"a\":tru}"), "invalid value");
    CHECK_STR(parse_error("{\"a\":True}"), "invalid value");
    CHECK_STR(parse_error("{\"a\":NaN}"), "invalid value");
    CHECK_STR(parse_error("{\"a\":+1}"), "invalid value");
    CHECK_STR(parse_error("{\"a\":.5}"), "invalid value");
    CHECK_STR(parse_error("{\"a\":-}"), "invalid number");
    CHECK_STR(parse_error("{\"a\":1.}"), "invalid number");
    CHECK_STR(parse_error("{\"a\":1e}"), "invalid number");
    CHECK_STR(parse_error("{\"a\":01}"), "expected ',' or '}'");
    CHECK_STR(parse_error("{\"a\":0x10}"), "expected ',' or '}'");
    CHECK_STR(parse_error("{\"a\":1e999}"), "number out of range");
    CHECK_STR(parse_error("{\"a\":1111111111111111111111111111111111111111111111111111111111"
                          "1111111111}"), "number too long");

    /* Embedded NUL byte in the raw input. */
    CHECK(json_parse_flat("{\"a\":\"x\0y\"}", 11, &o, NULL) != 0);
    CHECK(o.count == 0);

    /* A value that does not fit is an error, never silently cut short. */
    memset(buf, 0, sizeof(buf));
    strcpy(buf, "{\"a\":\"");
    memset(buf + 6, 'x', JSON_MAX_STRING); /* one byte too many */
    strcpy(buf + 6 + JSON_MAX_STRING, "\"}");
    CHECK_STR(parse_error(buf), "string too long");
    buf[6 + JSON_MAX_STRING - 1] = '"'; /* exactly the maximum */
    buf[6 + JSON_MAX_STRING] = '}';
    buf[6 + JSON_MAX_STRING + 1] = '\0';
    CHECK(parses(buf, &o) && strlen(o.fields[0].str) == JSON_MAX_STRING - 1);

    CHECK_STR(parse_error("{\"this_key_is_longer_than_the_32_byte_limit\":1}"), "key too long");

    /* More fields than the table holds. */
    {
        char many[512] = "{";
        for (int i = 0; i <= JSON_MAX_FIELDS; i++) {
            char one[24];
            snprintf(one, sizeof(one), "%s\"k%d\":%d", i ? "," : "", i, i);
            strcat(many, one);
        }
        strcat(many, "}");
        CHECK_STR(parse_error(many), "too many fields");
    }
}

/* --------------------------------------------------------------------------
 * Tests: line framing
 * -------------------------------------------------------------------------- */

struct line_log {
    int lines;
    int overflows;
    char last[64];
    size_t last_len;
};

static void log_line(void *ctx, const char *line, size_t len, int overflow)
{
    struct line_log *log = ctx;
    if (overflow) {
        log->overflows++;
        return;
    }
    log->lines++;
    log->last_len = len;
    size_t n = len < sizeof(log->last) - 1 ? len : sizeof(log->last) - 1;
    memcpy(log->last, line, n);
    log->last[n] = '\0';
}

static void test_linebuf(void)
{
    static struct linebuf lb;
    static char big[LINEBUF_MAX * 3];
    struct line_log log;

    memset(&log, 0, sizeof(log));
    linebuf_init(&lb);

    /* A line split across reads, CRLF endings, and blank lines. */
    linebuf_feed(&lb, "{\"cmd\":", 7, log_line, &log);
    CHECK(log.lines == 0);
    linebuf_feed(&lb, "\"ping\"}\r\n\n\r\nsecond\n", 20, log_line, &log);
    CHECK(log.lines == 2);
    CHECK_STR(log.last, "second");

    /* Two lines in one read; a partial third stays buffered. */
    linebuf_feed(&lb, "a\nb\nc", 5, log_line, &log);
    CHECK(log.lines == 4);
    CHECK_STR(log.last, "b");
    linebuf_feed(&lb, "\n", 1, log_line, &log);
    CHECK(log.lines == 5);
    CHECK_STR(log.last, "c");

    /* Exactly the maximum length is accepted. */
    memset(big, 'x', sizeof(big));
    linebuf_feed(&lb, big, LINEBUF_MAX, log_line, &log);
    linebuf_feed(&lb, "\n", 1, log_line, &log);
    CHECK(log.lines == 6 && log.overflows == 0 && log.last_len == LINEBUF_MAX);

    /*
     * An over-long line (previously: the connection stalled forever) is
     * reported exactly once, even when it arrives in pieces, and the next
     * line on the same connection is handled normally.
     */
    linebuf_feed(&lb, big, LINEBUF_MAX + 1, log_line, &log);
    CHECK(log.overflows == 1);
    linebuf_feed(&lb, big, sizeof(big), log_line, &log);
    CHECK(log.overflows == 1 && log.lines == 6);
    linebuf_feed(&lb, "tail\nnext\n", 10, log_line, &log);
    CHECK(log.overflows == 1 && log.lines == 7);
    CHECK_STR(log.last, "next");
}

/* --------------------------------------------------------------------------
 * Tests: device matching
 * -------------------------------------------------------------------------- */

static void test_find_device(void)
{
    struct mock m;
    struct audio_backend be;
    size_t idx = 99;
    mock_init(&m, &be);

    CHECK(find_device(m.devices, m.count, "Office TV", 0, &idx) == DEVICE_MATCH_OK && idx == 1);
    CHECK(find_device(m.devices, m.count, "office tv", 0, &idx) == DEVICE_MATCH_OK && idx == 1);
    CHECK(find_device(m.devices, m.count, "living", 0, &idx) == DEVICE_MATCH_OK && idx == 0);
    CHECK(find_device(m.devices, m.count, "Office", 0, &idx) == DEVICE_MATCH_AMBIGUOUS);
    CHECK(find_device(m.devices, m.count, "Speaker", 0, &idx) == DEVICE_MATCH_AMBIGUOUS);
    CHECK(find_device(m.devices, m.count, "Kitchen", 0, &idx) == DEVICE_MATCH_NONE);

    /* The empty name used to match the first device. */
    CHECK(find_device(m.devices, m.count, "", 0, &idx) == DEVICE_MATCH_NONE);
    CHECK(find_device(m.devices, m.count, NULL, 0, &idx) == DEVICE_MATCH_NONE);
    CHECK(find_device(m.devices, 0, "Office TV", 0, &idx) == DEVICE_MATCH_NONE);

    /* Direction filters. */
    CHECK(find_device(m.devices, m.count, "Desk Microphone", DEVICE_NEED_OUTPUT, &idx) ==
          DEVICE_MATCH_NONE);
    CHECK(find_device(m.devices, m.count, "Desk", DEVICE_NEED_INPUT, &idx) == DEVICE_MATCH_OK &&
          idx == 2);
    CHECK(find_device(m.devices, m.count, "Office TV", DEVICE_NEED_INPUT, &idx) ==
          DEVICE_MATCH_NONE);

    /* An exact match beats a substring match that would otherwise be ambiguous. */
    mock_add(&m, 14, "Office", 0, 2, 1);
    CHECK(find_device(m.devices, m.count, "office", 0, &idx) == DEVICE_MATCH_OK && idx == 4);
}

/* --------------------------------------------------------------------------
 * Tests: dispatcher
 * -------------------------------------------------------------------------- */

static void test_dispatch_malformed(void)
{
    static struct json_object scratch;
    struct mock m;
    struct audio_backend be;
    struct jbuf out;
    mock_init(&m, &be);
    jbuf_init(&out);

    static const char *const bad[] = {
        "",
        "not json",
        "{",
        "[]",
        "null",
        "{\"cmd\":\"ping\"} trailing",
        "{\"cmd\":{\"nested\":true}}",
        "{\"cmd\":\"hog\",\"device\":[\"Office TV\"]}",
        "{\"cmd\":\"ping\",\"cmd\":\"hog\"}",
        "{\"cmd\":\"set_output\",\"name\":\"Office TV\"",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        run(&be, &out, bad[i]);
        const char *err = error_of(&out, &scratch);
        CHECK(err && strncmp(err, "Invalid request: ", 17) == 0);
    }

    run(&be, &out, "{}");
    CHECK_STR(error_of(&out, &scratch), "Missing 'cmd' parameter");
    run(&be, &out, "{\"cmd\":5}");
    CHECK_STR(error_of(&out, &scratch), "'cmd' must be a string");
    run(&be, &out, "{\"cmd\":\"\"}");
    CHECK_STR(error_of(&out, &scratch), "'cmd' must not be empty");

    /* Client-supplied text is echoed back escaped, and decodes to the original. */
    run(&be, &out, "{\"cmd\":\"x\\\"y\\\\z\\n\\u0001\"}");
    CHECK_STR(out.data,
              "{\"ok\":false,\"error\":\"Unknown command: x\\\"y\\\\z\\n\\u0001\"}");
    CHECK_STR(error_of(&out, &scratch), "Unknown command: x\"y\\z\n\x01");

    /* Raw bytes that are not JSON at all, including NULs. */
    dispatch_request(&be, "\0\0{\"cmd\"\0", 9, &out);
    CHECK(is_valid_json_object(out.data, out.len));
    CHECK(error_of(&out, &scratch) != NULL);

    CHECK(mock_mutations(&m) == 0);
    jbuf_free(&out);
}

static void test_dispatch_read_only(void)
{
    static struct json_object scratch;
    struct mock m;
    struct audio_backend be;
    struct jbuf out;
    char expect[128];
    mock_init(&m, &be);
    jbuf_init(&out);

    snprintf(expect, sizeof(expect), "{\"ok\":true,\"version\":\"%s\",\"pid\":%d}",
             AUDIOD_VERSION, (int)getpid());
    CHECK_STR(run(&be, &out, "{\"cmd\":\"ping\"}"), expect);

    CHECK_STR(run(&be, &out, "{\"cmd\":\"status\"}"),
              "{\"ok\":true,\"default_output\":\"Living Room Speaker\",\"default_output_id\":10,"
              "\"default_input\":\"Desk Microphone\",\"default_input_id\":12,"
              "\"volume\":0.50,\"volume_pct\":50,\"muted\":false}");

    CHECK_STR(run(&be, &out, "{\"cmd\":\"get_volume\"}"),
              "{\"ok\":true,\"device\":\"Living Room Speaker\",\"volume\":0.50,"
              "\"volume_pct\":50,\"muted\":false}");

    /* A device without a volume control is an error, not a bogus -100%. */
    m.default_output = 11;
    run(&be, &out, "{\"cmd\":\"get_volume\"}");
    CHECK_STR(error_of(&out, &scratch), "Device has no readable volume control: Office TV");
    CHECK(strstr(run(&be, &out, "{\"cmd\":\"status\"}"),
                 "\"volume\":null,\"volume_pct\":null") != NULL);

    /* No default devices at all. */
    m.default_output = 0;
    m.default_input = 0;
    run(&be, &out, "{\"cmd\":\"get_volume\"}");
    CHECK_STR(error_of(&out, &scratch), "No default output device");
    CHECK_STR(run(&be, &out, "{\"cmd\":\"status\"}"),
              "{\"ok\":true,\"default_output\":null,\"default_output_id\":null,"
              "\"default_input\":null,\"default_input_id\":null,"
              "\"volume\":null,\"volume_pct\":null,\"muted\":false}");

    /* Enumeration failure and the empty list. */
    m.list_fails = 1;
    run(&be, &out, "{\"cmd\":\"list_devices\"}");
    CHECK_STR(error_of(&out, &scratch), "Failed to enumerate audio devices");
    m.list_fails = 0;
    m.count = 0;
    CHECK_STR(run(&be, &out, "{\"cmd\":\"list_devices\"}"), "{\"ok\":true,\"devices\":[]}");

    CHECK(mock_mutations(&m) == 0);
    jbuf_free(&out);
}

/* Device names come from hardware and Bluetooth peers: treat them as hostile. */
static void test_dispatch_hostile_device_names(void)
{
    struct mock m;
    struct audio_backend be;
    struct jbuf out;
    const char *resp;
    mock_init(&m, &be);
    jbuf_init(&out);

    m.count = 0;
    mock_add(&m, 20, "Evil\",\"ok\":false,\"x\":\"", 0, 2, 1);
    mock_add(&m, 21, "Line\nBreak\\ \x01 \xff\xfe", 2, 2, 0);
    m.default_output = 20;
    m.default_input = 21;

    resp = run(&be, &out, "{\"cmd\":\"list_devices\"}");
    CHECK(strstr(resp, "\"name\":\"Evil\\\",\\\"ok\\\":false,\\\"x\\\":\\\"\"") != NULL);
    CHECK(strstr(resp, "\"name\":\"Line\\nBreak\\\\ \\u0001 \\ufffd\\ufffd\"") != NULL);
    CHECK(strchr(resp, '\n') == NULL); /* a raw newline would break the framing */
    CHECK(strstr(resp, "\"is_default_output\":true") != NULL);

    resp = run(&be, &out, "{\"cmd\":\"status\"}");
    CHECK(strncmp(resp, "{\"ok\":true,", 11) == 0);
    CHECK(strchr(resp, '\n') == NULL);

    resp = run(&be, &out, "{\"cmd\":\"set_output\",\"name\":\"evil\"}");
    CHECK(strncmp(resp, "{\"ok\":true,\"device\":\"Evil\\\"", 27) == 0);
    CHECK(m.set_default_calls == 1 && m.last_id == 20);

    /* Maximum-length names made of characters that all need escaping. */
    m.count = 0;
    for (int i = 0; i < MOCK_MAX_DEVICES; i++) {
        struct audio_device *d = &m.devices[m.count++];
        memset(d, 0, sizeof(*d));
        d->id = (uint32_t)(100 + i);
        memset(d->name, '"', sizeof(d->name) - 1);
        memset(d->uid, '\\', sizeof(d->uid) - 1);
        d->transport = "usb";
        d->hog_pid = -1;
    }
    resp = run(&be, &out, "{\"cmd\":\"list_devices\"}");
    CHECK(out.len > (size_t)MOCK_MAX_DEVICES * 4 * (AUDIO_NAME_MAX - 1));
    CHECK(resp[out.len - 1] == '}' && resp[out.len - 2] == ']');

    jbuf_free(&out);
}

static void test_dispatch_set_default(void)
{
    static struct json_object scratch;
    struct mock m;
    struct audio_backend be;
    struct jbuf out;
    mock_init(&m, &be);
    jbuf_init(&out);

    /* Missing, empty or mistyped names must never select a device. */
    run(&be, &out, "{\"cmd\":\"set_output\"}");
    CHECK_STR(error_of(&out, &scratch), "Missing 'name' parameter");
    run(&be, &out, "{\"cmd\":\"set_output\",\"name\":\"\"}");
    CHECK_STR(error_of(&out, &scratch), "'name' must not be empty");
    run(&be, &out, "{\"cmd\":\"set_input\",\"name\":7}");
    CHECK_STR(error_of(&out, &scratch), "'name' must be a string");
    run(&be, &out, "{\"cmd\":\"set_input\",\"name\":null}");
    CHECK_STR(error_of(&out, &scratch), "'name' must be a string");
    run(&be, &out, "{\"cmd\":\"set_output\",\"device\":\"Office TV\"}");
    CHECK_STR(error_of(&out, &scratch), "Missing 'name' parameter");
    CHECK(mock_mutations(&m) == 0);

    run(&be, &out, "{\"cmd\":\"set_output\",\"name\":\"Kitchen \\\"Radio\\\"\"}");
    CHECK_STR(error_of(&out, &scratch), "Device not found: Kitchen \"Radio\"");
    run(&be, &out, "{\"cmd\":\"set_output\",\"name\":\"Office\"}");
    CHECK_STR(error_of(&out, &scratch), "Device name matches more than one device: Office");
    run(&be, &out, "{\"cmd\":\"set_output\",\"name\":\"Desk Microphone\"}");
    CHECK_STR(error_of(&out, &scratch), "Device not found: Desk Microphone");
    run(&be, &out, "{\"cmd\":\"set_input\",\"name\":\"Office TV\"}");
    CHECK_STR(error_of(&out, &scratch), "Device not found: Office TV");
    CHECK(mock_mutations(&m) == 0);

    CHECK_STR(run(&be, &out, "{\"cmd\":\"set_output\",\"name\":\"office tv\"}"),
              "{\"ok\":true,\"device\":\"Office TV\",\"id\":11}");
    CHECK(m.set_default_calls == 1 && m.last_id == 11 && m.last_dir == AUDIO_OUTPUT);

    CHECK_STR(run(&be, &out, "{\"cmd\":\"set_input\",\"name\":\"Desk\"}"),
              "{\"ok\":true,\"device\":\"Desk Microphone\",\"id\":12}");
    CHECK(m.set_default_calls == 2 && m.last_id == 12 && m.last_dir == AUDIO_INPUT);

    m.set_status = -50;
    CHECK_STR(run(&be, &out, "{\"cmd\":\"set_output\",\"name\":\"Office TV\"}"),
              "{\"ok\":false,\"error\":\"Failed to set default device\",\"code\":-50}");

    jbuf_free(&out);
}

static void test_dispatch_volume_and_mute(void)
{
    static struct json_object scratch;
    struct mock m;
    struct audio_backend be;
    struct jbuf out;
    mock_init(&m, &be);
    jbuf_init(&out);

    run(&be, &out, "{\"cmd\":\"set_volume\"}");
    CHECK_STR(error_of(&out, &scratch), "Missing 'level' parameter");
    static const char *const bad_levels[] = {
        "{\"cmd\":\"set_volume\",\"level\":\"50\"}",
        "{\"cmd\":\"set_volume\",\"level\":true}",
        "{\"cmd\":\"set_volume\",\"level\":null}",
        "{\"cmd\":\"set_volume\",\"level\":-1}",
        "{\"cmd\":\"set_volume\",\"level\":100.5}",
        "{\"cmd\":\"set_volume\",\"level\":1e9}",
    };
    for (size_t i = 0; i < sizeof(bad_levels) / sizeof(bad_levels[0]); i++) {
        run(&be, &out, bad_levels[i]);
        CHECK_STR(error_of(&out, &scratch), "'level' must be a number between 0 and 100");
    }

    /* An invalid 'device' must not fall back to the default device. */
    run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":10,\"device\":\"\"}");
    CHECK_STR(error_of(&out, &scratch), "'device' must not be empty");
    run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":10,\"device\":3}");
    CHECK_STR(error_of(&out, &scratch), "'device' must be a string");
    run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":10,\"device\":\"Kitchen\"}");
    CHECK_STR(error_of(&out, &scratch), "Device not found: Kitchen");
    CHECK(mock_mutations(&m) == 0);

    CHECK_STR(run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":42}"),
              "{\"ok\":true,\"device\":\"Living Room Speaker\",\"volume_pct\":42}");
    CHECK(m.set_volume_calls == 1 && m.last_id == 10);
    CHECK(m.last_volume > 0.4199 && m.last_volume < 0.4201);

    /* 29% used to be reported as 28 because of float truncation. */
    CHECK_STR(run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":29,\"device\":\"Office Speaker\"}"),
              "{\"ok\":true,\"device\":\"Office Speaker\",\"volume_pct\":29}");
    CHECK(m.set_volume_calls == 2 && m.last_id == 13);

    CHECK_STR(run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":0}"),
              "{\"ok\":true,\"device\":\"Living Room Speaker\",\"volume_pct\":0}");
    CHECK_STR(run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":100}"),
              "{\"ok\":true,\"device\":\"Living Room Speaker\",\"volume_pct\":100}");

    /* A backend failure is reported as a failure. */
    m.set_status = 2003332927;
    CHECK_STR(run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":42}"),
              "{\"ok\":false,\"error\":\"Failed to set volume\",\"code\":2003332927}");
    CHECK_STR(run(&be, &out, "{\"cmd\":\"mute\",\"muted\":true}"),
              "{\"ok\":false,\"error\":\"Failed to set mute\",\"code\":2003332927}");
    m.set_status = 0;

    /* mute requires an explicit boolean; it used to default to "unmute". */
    int before = mock_mutations(&m);
    run(&be, &out, "{\"cmd\":\"mute\"}");
    CHECK_STR(error_of(&out, &scratch), "Missing 'muted' parameter");
    run(&be, &out, "{\"cmd\":\"mute\",\"muted\":1}");
    CHECK_STR(error_of(&out, &scratch), "'muted' must be true or false");
    run(&be, &out, "{\"cmd\":\"mute\",\"muted\":\"true\"}");
    CHECK_STR(error_of(&out, &scratch), "'muted' must be true or false");
    CHECK(mock_mutations(&m) == before);

    CHECK_STR(run(&be, &out, "{\"cmd\":\"mute\",\"muted\":true}"),
              "{\"ok\":true,\"device\":\"Living Room Speaker\",\"muted\":true}");
    CHECK(m.last_flag == 1 && m.last_id == 10);
    CHECK_STR(run(&be, &out, "{\"cmd\":\"mute\",\"muted\":false}"),
              "{\"ok\":true,\"device\":\"Living Room Speaker\",\"muted\":false}");
    CHECK(m.last_flag == 0);

    m.default_output = 0;
    before = mock_mutations(&m);
    run(&be, &out, "{\"cmd\":\"set_volume\",\"level\":42}");
    CHECK_STR(error_of(&out, &scratch), "No default output device");
    run(&be, &out, "{\"cmd\":\"mute\",\"muted\":true}");
    CHECK_STR(error_of(&out, &scratch), "No default output device");
    CHECK(mock_mutations(&m) == before);

    jbuf_free(&out);
}

static void test_dispatch_hog(void)
{
    static struct json_object scratch;
    struct mock m;
    struct audio_backend be;
    struct jbuf out;
    char expect[160];
    int self = (int)getpid();
    mock_init(&m, &be);
    jbuf_init(&out);

    /* {"cmd":"hog"} used to take exclusive access to an arbitrary device. */
    run(&be, &out, "{\"cmd\":\"hog\"}");
    CHECK_STR(error_of(&out, &scratch), "Missing 'device' parameter");
    run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"\"}");
    CHECK_STR(error_of(&out, &scratch), "'device' must not be empty");
    run(&be, &out, "{\"cmd\":\"hog\",\"name\":\"Office TV\"}");
    CHECK_STR(error_of(&out, &scratch), "Missing 'device' parameter");
    run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office TV\",\"release\":\"no\"}");
    CHECK_STR(error_of(&out, &scratch), "'release' must be true or false");
    run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office\"}");
    CHECK_STR(error_of(&out, &scratch), "Device name matches more than one device: Office");
    run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Kitchen\"}");
    CHECK_STR(error_of(&out, &scratch), "Device not found: Kitchen");
    CHECK(mock_mutations(&m) == 0);

    /* Releasing a device nobody holds is a no-op. */
    CHECK_STR(run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office TV\",\"release\":true}"),
              "{\"ok\":true,\"device\":\"Office TV\",\"hog_pid\":-1}");
    CHECK(m.set_hog_calls == 0);

    snprintf(expect, sizeof(expect), "{\"ok\":true,\"device\":\"Office TV\",\"hog_pid\":%d}", self);
    CHECK_STR(run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office TV\"}"), expect);
    CHECK(m.set_hog_calls == 1 && m.last_id == 11 && m.last_flag == 0);

    /* Already held by us: acquiring again does nothing; releasing calls through. */
    m.devices[1].hog_pid = self;
    CHECK_STR(run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office TV\",\"release\":false}"),
              expect);
    CHECK(m.set_hog_calls == 1);
    CHECK_STR(run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office TV\",\"release\":true}"),
              "{\"ok\":true,\"device\":\"Office TV\",\"hog_pid\":-1}");
    CHECK(m.set_hog_calls == 2 && m.last_flag == 1);

    /* Held by someone else: neither take nor release. */
    m.devices[1].hog_pid = self + 1;
    snprintf(expect, sizeof(expect), "Device is held exclusively by another process (pid %d)",
             self + 1);
    run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office TV\"}");
    CHECK_STR(error_of(&out, &scratch), expect);
    run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office TV\",\"release\":true}");
    CHECK_STR(error_of(&out, &scratch), expect);
    CHECK(m.set_hog_calls == 2);

    m.devices[1].hog_pid = -1;
    m.set_status = -1;
    CHECK_STR(run(&be, &out, "{\"cmd\":\"hog\",\"device\":\"Office TV\"}"),
              "{\"ok\":false,\"error\":\"Failed to change exclusive access\",\"code\":-1}");

    jbuf_free(&out);
}

/* --------------------------------------------------------------------------
 * Tests: randomised input (deterministic seed; most useful under `make test-asan`)
 * -------------------------------------------------------------------------- */

static uint32_t rng_state = 0x2545F491u;

static uint32_t rng(void)
{
    rng_state ^= rng_state << 13;
    rng_state ^= rng_state >> 17;
    rng_state ^= rng_state << 5;
    return rng_state;
}

static void test_dispatch_random_input(void)
{
    static const char *const seeds[] = {
        "{\"cmd\":\"list_devices\"}",
        "{\"cmd\":\"set_output\",\"name\":\"Office TV\"}",
        "{\"cmd\":\"set_volume\",\"level\":42,\"device\":\"Living Room Speaker\"}",
        "{\"cmd\":\"mute\",\"muted\":true}",
        "{\"cmd\":\"hog\",\"device\":\"Office TV\",\"release\":false}",
        "{\"cmd\":\"x\",\"s\":\"\\u00e9\\ud83d\\udd0a\\n\",\"n\":-1.5e3,\"z\":null}",
    };
    struct mock m;
    struct audio_backend be;
    struct jbuf out;
    char buf[256];
    int invalid = 0;
    mock_init(&m, &be);
    jbuf_init(&out);

    /* Mutated copies of valid requests. */
    for (int iter = 0; iter < 20000; iter++) {
        const char *seed = seeds[rng() % (sizeof(seeds) / sizeof(seeds[0]))];
        size_t len = strlen(seed);
        memcpy(buf, seed, len);
        int flips = 1 + (int)(rng() % 3);
        for (int k = 0; k < flips; k++) {
            size_t pos = rng() % len;
            switch (rng() % 3) {
            case 0: buf[pos] = (char)(rng() & 0xFF); break;
            case 1: len = pos + 1; break; /* truncate */
            default: buf[pos] = "\"\\{}[],:\n\0"[rng() % 10]; break;
            }
        }
        dispatch_request(&be, buf, len, &out);
        if (!jbuf_ok(&out) || !is_valid_json_object(out.data, out.len)) invalid++;
    }

    /* Pure noise. */
    for (int iter = 0; iter < 20000; iter++) {
        size_t len = rng() % sizeof(buf);
        for (size_t i = 0; i < len; i++) buf[i] = (char)(rng() & 0xFF);
        dispatch_request(&be, buf, len, &out);
        if (!jbuf_ok(&out) || !is_valid_json_object(out.data, out.len)) invalid++;
    }

    CHECK(invalid == 0);
    jbuf_free(&out);
}

int main(void)
{
    test_escaping();
    test_no_truncation();
    test_parser_accepts();
    test_parser_rejects();
    test_linebuf();
    test_find_device();
    test_dispatch_malformed();
    test_dispatch_read_only();
    test_dispatch_hostile_device_names();
    test_dispatch_set_default();
    test_dispatch_volume_and_mute();
    test_dispatch_hog();
    test_dispatch_random_input();

    printf("%d checks, %d failed\n", checks_run, checks_failed);
    return checks_failed == 0 ? 0 : 1;
}
