/*
 * linebuf.c - see linebuf.h.
 */
#include "linebuf.h"

void linebuf_init(struct linebuf *lb)
{
    lb->len = 0;
    lb->discarding = 0;
}

void linebuf_feed(struct linebuf *lb, const char *chunk, size_t n,
                  linebuf_cb cb, void *ctx)
{
    for (size_t i = 0; i < n; i++) {
        char c = chunk[i];

        if (c == '\n') {
            if (lb->discarding) {
                lb->discarding = 0;
            } else {
                size_t len = lb->len;
                if (len > 0 && lb->data[len - 1] == '\r') len--;
                if (len > 0) cb(ctx, lb->data, len, 0);
            }
            lb->len = 0;
            continue;
        }

        if (lb->discarding) continue;

        if (lb->len == LINEBUF_MAX) {
            lb->discarding = 1;
            lb->len = 0;
            cb(ctx, NULL, 0, 1);
            continue;
        }

        lb->data[lb->len++] = c;
    }
}
