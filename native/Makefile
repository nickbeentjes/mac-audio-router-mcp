# audiod - native CoreAudio daemon for mac-audio-router-mcp
#
#   make            build ./audiod
#   make test       build and run the unit tests (no CoreAudio, no side effects)
#   make test-asan  the same tests under AddressSanitizer + UBSan
#   make clean

CC ?= cc
CFLAGS ?= -O2
WARNINGS = -std=c11 -Wall -Wextra -Wpedantic -Werror -Wshadow -Wconversion \
           -Wstrict-prototypes -Wmissing-prototypes -Wformat=2
FRAMEWORKS = -framework CoreAudio -framework CoreFoundation
PREFIX ?= /usr/local

# Portable modules: request parsing, dispatch and line framing.
CORE_SRC = json.c dispatch.c linebuf.c
CORE_HDR = json.h dispatch.h linebuf.h
DAEMON_SRC = audiod.c coreaudio_backend.c $(CORE_SRC)
TEST_SRC = tests/test_audiod.c $(CORE_SRC)

.PHONY: all test test-asan clean install

all: audiod

audiod: $(DAEMON_SRC) $(CORE_HDR) coreaudio_backend.h
	$(CC) $(CFLAGS) $(WARNINGS) -o $@ $(DAEMON_SRC) $(FRAMEWORKS)

tests/test_audiod: $(TEST_SRC) $(CORE_HDR)
	$(CC) -O1 -g $(WARNINGS) -I. -o $@ $(TEST_SRC)

tests/test_audiod_asan: $(TEST_SRC) $(CORE_HDR)
	$(CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined \
	    -fno-omit-frame-pointer $(WARNINGS) -I. -o $@ $(TEST_SRC)

test: tests/test_audiod
	./tests/test_audiod

test-asan: tests/test_audiod_asan
	./tests/test_audiod_asan

clean:
	rm -f audiod tests/test_audiod tests/test_audiod_asan
	rm -rf tests/*.dSYM

install: audiod
	install -d $(PREFIX)/bin
	install -m 0755 audiod $(PREFIX)/bin/audiod
