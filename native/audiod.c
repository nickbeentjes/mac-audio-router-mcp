/*
 * audiod - small CoreAudio control daemon for mac-audio-router-mcp.
 *
 * Listens on a Unix domain socket and answers newline-delimited JSON
 * requests, one JSON object per line:
 *
 *   {"cmd":"list_devices"}\n  ->  {"ok":true,"devices":[...],"_us":123}\n
 *
 * Access control: the socket is created with mode 0600 in a per-user
 * directory, and every connection's peer uid is checked with getpeereid(), so
 * only processes running as the same user can issue commands.
 *
 * Usage: audiod [-v] [SOCKET_PATH]
 *
 * The socket path is taken from the first argument, else $AUDIOD_SOCK, else
 * ~/Library/Application Support/mac-audio-router-mcp/audiod.sock.
 */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#include "coreaudio_backend.h"
#include "dispatch.h"
#include "json.h"
#include "linebuf.h"

#define MAX_CLIENTS 16
#define READ_CHUNK 4096
#define MAX_PENDING_OUTPUT ((size_t)4 * 1024 * 1024)
#define IDLE_TIMEOUT_SECONDS 60
#define DEFAULT_SOCKET_DIR "Library/Application Support/mac-audio-router-mcp"
#define DEFAULT_SOCKET_NAME "audiod.sock"

/* --------------------------------------------------------------------------
 * Clients
 * -------------------------------------------------------------------------- */

struct client {
    int fd; /* -1 when the slot is free */
    struct linebuf in;
    char *out; /* queued response bytes not yet written */
    size_t out_len;
    size_t out_off;
    time_t last_active; /* CLOCK_MONOTONIC seconds */
    int failed;         /* close as soon as possible */
};

static struct client clients[MAX_CLIENTS];
static struct jbuf response;
static const struct audio_backend *backend;
static int verbose;

static volatile sig_atomic_t stop_requested = 0;

static void handle_signal(int sig)
{
    (void)sig;
    stop_requested = 1;
}

static time_t monotonic_seconds(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec;
}

static long elapsed_us(const struct timespec *t0, const struct timespec *t1)
{
    return (long)(t1->tv_sec - t0->tv_sec) * 1000000L + (t1->tv_nsec - t0->tv_nsec) / 1000L;
}

static void client_close(struct client *c)
{
    if (c->fd >= 0) close(c->fd);
    free(c->out);
    c->fd = -1;
    c->out = NULL;
    c->out_len = 0;
    c->out_off = 0;
    c->failed = 0;
}

static size_t client_pending(const struct client *c)
{
    return c->out_len - c->out_off;
}

/* Queue bytes for a client. Marks the client failed if they cannot be queued. */
static void client_queue(struct client *c, const char *data, size_t n)
{
    if (c->failed) return;

    /* Reclaim the already-written prefix before growing. */
    if (c->out_off > 0) {
        memmove(c->out, c->out + c->out_off, client_pending(c));
        c->out_len -= c->out_off;
        c->out_off = 0;
    }
    if (c->out_len + n > MAX_PENDING_OUTPUT) {
        c->failed = 1; /* client is not reading its responses */
        return;
    }
    char *p = realloc(c->out, c->out_len + n);
    if (!p) {
        c->failed = 1;
        return;
    }
    c->out = p;
    memcpy(c->out + c->out_len, data, n);
    c->out_len += n;
}

/* Write as much queued output as the socket accepts right now. */
static void client_flush(struct client *c)
{
    while (!c->failed && client_pending(c) > 0) {
        ssize_t w = write(c->fd, c->out + c->out_off, client_pending(c));
        if (w > 0) {
            c->out_off += (size_t)w;
        } else if (w < 0 && errno == EINTR) {
            continue;
        } else if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            return; /* poll() will tell us when there is room */
        } else {
            c->failed = 1; /* peer went away or hard error */
        }
    }
    if (client_pending(c) == 0) {
        c->out_len = 0;
        c->out_off = 0;
    }
}

/* linebuf callback: handle one request line from a client. */
static void on_line(void *ctx, const char *line, size_t len, int overflow)
{
    struct client *c = ctx;
    struct timespec t0, t1;
    char timing[48];

    if (c->failed) return;

    clock_gettime(CLOCK_MONOTONIC, &t0);
    if (overflow) {
        dispatch_error(&response, "Request too long");
    } else {
        dispatch_request(backend, line, len, &response);
    }
    clock_gettime(CLOCK_MONOTONIC, &t1);

    if (!jbuf_ok(&response)) {
        /* Never send a truncated object: replace it with a small error. */
        dispatch_error(&response, "Out of memory while building response");
    }

    /* Every reply is a single object; splice the timing in before its '}'. */
    if (jbuf_ok(&response) && response.len > 0 && response.data[response.len - 1] == '}') {
        response.len--;
        int n = snprintf(timing, sizeof(timing), ",\"_us\":%ld}\n", elapsed_us(&t0, &t1));
        if (n > 0) jbuf_raw_n(&response, timing, (size_t)n);
    }
    if (!jbuf_ok(&response)) {
        c->failed = 1;
        return;
    }

    client_queue(c, response.data, response.len);
    if (verbose) {
        /* The response is escaped JSON, so it is safe to print as-is. */
        fprintf(stderr, "audiod: %.*s", response.len > 160 ? 160 : (int)response.len,
                response.data);
        if (response.len > 160) fputs("...\n", stderr);
    }
}

static void client_read(struct client *c)
{
    char chunk[READ_CHUNK];
    ssize_t n = read(c->fd, chunk, sizeof(chunk));

    if (n > 0) {
        c->last_active = monotonic_seconds();
        linebuf_feed(&c->in, chunk, (size_t)n, on_line, c);
        client_flush(c);
    } else if (n == 0) {
        c->failed = 1; /* EOF */
    } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
        c->failed = 1;
    }
}

static int set_nonblocking(int fd)
{
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static void accept_clients(int server_fd)
{
    for (;;) {
        uid_t peer_uid = (uid_t)-1;
        gid_t peer_gid = (gid_t)-1;
        struct client *slot = NULL;

        int fd = accept(server_fd, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR) continue;
            return; /* EAGAIN: no more pending connections */
        }

        /* Only the user who started the daemon may talk to it. */
        if (getpeereid(fd, &peer_uid, &peer_gid) != 0 || peer_uid != geteuid()) {
            if (verbose) fprintf(stderr, "audiod: rejected connection from another user\n");
            close(fd);
            continue;
        }
        if (set_nonblocking(fd) != 0) {
            close(fd);
            continue;
        }

        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (clients[i].fd < 0) {
                slot = &clients[i];
                break;
            }
        }
        if (!slot) {
            close(fd); /* at capacity */
            continue;
        }

        slot->fd = fd;
        slot->failed = 0;
        slot->last_active = monotonic_seconds();
        linebuf_init(&slot->in);
    }
}

/* --------------------------------------------------------------------------
 * Socket setup
 * -------------------------------------------------------------------------- */

static const char *home_directory(void)
{
    const char *home = getenv("HOME");
    if (home && home[0] == '/') return home;
    struct passwd *pw = getpwuid(getuid());
    return (pw && pw->pw_dir && pw->pw_dir[0] == '/') ? pw->pw_dir : NULL;
}

/*
 * Build the default socket path and make sure its directory exists, belongs
 * to us and is not writable by anyone else.
 */
static int default_socket_path(char *buf, size_t buflen)
{
    char dir[PATH_MAX];
    struct stat st;
    const char *home = home_directory();

    if (!home) {
        fprintf(stderr, "audiod: cannot determine home directory; pass a socket path\n");
        return -1;
    }
    if (snprintf(dir, sizeof(dir), "%s/%s", home, DEFAULT_SOCKET_DIR) >= (int)sizeof(dir)) {
        fprintf(stderr, "audiod: home directory path is too long\n");
        return -1;
    }
    if (mkdir(dir, 0700) != 0 && errno != EEXIST) {
        fprintf(stderr, "audiod: cannot create %s: %s\n", dir, strerror(errno));
        return -1;
    }
    if (lstat(dir, &st) != 0 || !S_ISDIR(st.st_mode)) {
        fprintf(stderr, "audiod: %s is not a directory\n", dir);
        return -1;
    }
    if (st.st_uid != geteuid() || (st.st_mode & (S_IWGRP | S_IWOTH)) != 0) {
        fprintf(stderr, "audiod: refusing to use %s: it must be owned by you and not "
                        "writable by others\n", dir);
        return -1;
    }
    if (snprintf(buf, buflen, "%s/%s", dir, DEFAULT_SOCKET_NAME) >= (int)buflen) {
        fprintf(stderr, "audiod: socket path is too long\n");
        return -1;
    }
    return 0;
}

/*
 * Take an exclusive lock next to the socket so that two daemons can never
 * serve (or unlink) the same path. The descriptor is intentionally kept open
 * for the life of the process.
 */
static int acquire_lock(const char *sock_path)
{
    char lock_path[PATH_MAX];
    if (snprintf(lock_path, sizeof(lock_path), "%s.lock", sock_path) >= (int)sizeof(lock_path)) {
        fprintf(stderr, "audiod: socket path is too long\n");
        return -1;
    }
    int fd = open(lock_path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) {
        fprintf(stderr, "audiod: cannot open lock file %s: %s\n", lock_path, strerror(errno));
        return -1;
    }
    if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
        if (errno == EWOULDBLOCK) {
            fprintf(stderr, "audiod: another audiod is already serving %s\n", sock_path);
        } else {
            fprintf(stderr, "audiod: cannot lock %s: %s\n", lock_path, strerror(errno));
        }
        close(fd);
        return -1;
    }
    return fd;
}

/*
 * Remove a leftover socket from a previous run. Anything at the path that is
 * not a socket owned by us is left alone and treated as an error.
 */
static int remove_stale_socket(const char *path)
{
    struct stat st;
    if (lstat(path, &st) != 0) {
        if (errno == ENOENT) return 0;
        fprintf(stderr, "audiod: cannot stat %s: %s\n", path, strerror(errno));
        return -1;
    }
    if (!S_ISSOCK(st.st_mode)) {
        fprintf(stderr, "audiod: refusing to replace %s: it is not a socket\n", path);
        return -1;
    }
    if (st.st_uid != geteuid()) {
        fprintf(stderr, "audiod: refusing to replace %s: it belongs to another user\n", path);
        return -1;
    }
    if (unlink(path) != 0) {
        fprintf(stderr, "audiod: cannot remove stale socket %s: %s\n", path, strerror(errno));
        return -1;
    }
    return 0;
}

static int open_server_socket(const char *path, struct stat *bound)
{
    struct sockaddr_un addr;

    if (strlen(path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "audiod: socket path is too long (%zu bytes, limit %zu): %s\n",
                strlen(path), sizeof(addr.sun_path) - 1, path);
        return -1;
    }
    if (remove_stale_socket(path) != 0) return -1;

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        perror("audiod: socket");
        return -1;
    }

    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, path, strlen(path) + 1);

    /* Create the socket inode private from the start, then pin the mode. */
    umask(077);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        fprintf(stderr, "audiod: cannot bind %s: %s\n", path, strerror(errno));
        close(fd);
        return -1;
    }
    if (chmod(path, 0600) != 0 || lstat(path, bound) != 0) {
        fprintf(stderr, "audiod: cannot secure %s: %s\n", path, strerror(errno));
        close(fd);
        unlink(path);
        return -1;
    }
    if (listen(fd, MAX_CLIENTS) != 0 || set_nonblocking(fd) != 0) {
        fprintf(stderr, "audiod: cannot listen on %s: %s\n", path, strerror(errno));
        close(fd);
        unlink(path);
        return -1;
    }
    return fd;
}

/* Unlink the socket on exit, but only if it is still the one we created. */
static void remove_own_socket(const char *path, const struct stat *bound)
{
    struct stat st;
    if (lstat(path, &st) == 0 && S_ISSOCK(st.st_mode) && st.st_dev == bound->st_dev &&
        st.st_ino == bound->st_ino) {
        unlink(path);
    }
}

/* --------------------------------------------------------------------------
 * Main loop
 * -------------------------------------------------------------------------- */

static void usage(FILE *f)
{
    fprintf(f,
            "Usage: audiod [-v] [SOCKET_PATH]\n"
            "\n"
            "  -v           log each response to stderr\n"
            "  -h, --help   show this help\n"
            "  --version    print the version\n"
            "\n"
            "SOCKET_PATH defaults to $AUDIOD_SOCK, then to\n"
            "~/" DEFAULT_SOCKET_DIR "/" DEFAULT_SOCKET_NAME "\n");
}

static void serve(int server_fd)
{
    while (!stop_requested) {
        struct pollfd fds[MAX_CLIENTS + 1];
        struct client *owner[MAX_CLIENTS + 1];
        nfds_t nfds = 0;

        fds[nfds].fd = server_fd;
        fds[nfds].events = POLLIN;
        fds[nfds].revents = 0;
        owner[nfds++] = NULL;

        for (int i = 0; i < MAX_CLIENTS; i++) {
            struct client *c = &clients[i];
            if (c->fd < 0) continue;
            fds[nfds].fd = c->fd;
            /* Do not read more requests until earlier replies are delivered. */
            fds[nfds].events = client_pending(c) > 0 ? POLLOUT : POLLIN;
            fds[nfds].revents = 0;
            owner[nfds++] = c;
        }

        int ready = poll(fds, nfds, 1000);
        if (ready < 0) {
            if (errno == EINTR) continue;
            perror("audiod: poll");
            break;
        }

        time_t now = monotonic_seconds();
        for (nfds_t i = 1; i < nfds; i++) {
            struct client *c = owner[i];
            if (fds[i].revents & POLLOUT) {
                client_flush(c);
            } else if (fds[i].revents & POLLIN) {
                client_read(c);
            } else if (fds[i].revents & (POLLHUP | POLLERR | POLLNVAL)) {
                c->failed = 1;
            }
            if (!c->failed && now - c->last_active > IDLE_TIMEOUT_SECONDS) c->failed = 1;
            if (c->failed) client_close(c);
        }

        if (fds[0].revents & POLLIN) accept_clients(server_fd);
    }
}

int main(int argc, char **argv)
{
    char default_path[PATH_MAX];
    const char *sock_path = NULL;
    struct sigaction sa;
    struct stat bound;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
            usage(stdout);
            return 0;
        } else if (strcmp(argv[i], "--version") == 0) {
            puts("audiod " AUDIOD_VERSION);
            return 0;
        } else if (strcmp(argv[i], "-v") == 0) {
            verbose = 1;
        } else if (argv[i][0] == '-' || sock_path) {
            usage(stderr);
            return 2;
        } else {
            sock_path = argv[i];
        }
    }

    if (!sock_path) {
        const char *env = getenv("AUDIOD_SOCK");
        if (env && env[0] != '\0') sock_path = env;
    }
    if (!sock_path) {
        if (default_socket_path(default_path, sizeof(default_path)) != 0) return 1;
        sock_path = default_path;
    }

    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handle_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    for (int i = 0; i < MAX_CLIENTS; i++) clients[i].fd = -1;
    jbuf_init(&response);
    backend = coreaudio_backend();

    int lock_fd = acquire_lock(sock_path);
    if (lock_fd < 0) return 1;

    int server_fd = open_server_socket(sock_path, &bound);
    if (server_fd < 0) return 1;

    fprintf(stderr, "audiod " AUDIOD_VERSION " listening on %s (pid %d)\n", sock_path,
            (int)getpid());

    serve(server_fd);

    fprintf(stderr, "audiod: shutting down\n");
    for (int i = 0; i < MAX_CLIENTS; i++) {
        if (clients[i].fd >= 0) client_close(&clients[i]);
    }
    close(server_fd);
    remove_own_socket(sock_path, &bound);
    close(lock_fd);
    jbuf_free(&response);
    return 0;
}
