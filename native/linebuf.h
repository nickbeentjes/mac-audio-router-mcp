/*
 * linebuf.h - newline framing for one client connection.
 *
 * Bytes are fed in as they arrive; the callback fires once per complete line.
 * A line longer than LINEBUF_MAX is reported once (overflow = 1) and the rest
 * of it is discarded up to the next newline, so an over-long request gets an
 * error reply instead of stalling the connection.
 */
#ifndef AUDIOD_LINEBUF_H
#define AUDIOD_LINEBUF_H

#include <stddef.h>

#define LINEBUF_MAX 8192

struct linebuf {
    char data[LINEBUF_MAX];
    size_t len;
    int discarding;
};

/*
 * Called for every complete, non-empty line (without the trailing newline or
 * carriage return; not NUL-terminated). When overflow is non-zero the line was
 * too long: `line` is NULL and `len` is 0.
 */
typedef void (*linebuf_cb)(void *ctx, const char *line, size_t len, int overflow);

void linebuf_init(struct linebuf *lb);
void linebuf_feed(struct linebuf *lb, const char *chunk, size_t n,
                  linebuf_cb cb, void *ctx);

#endif /* AUDIOD_LINEBUF_H */
