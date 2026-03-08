CC = cc
CFLAGS = -O2 -Wall -Wextra -Wpedantic
FRAMEWORKS = -framework CoreAudio -framework AudioToolbox -framework CoreFoundation
TARGET = audiod

.PHONY: all clean install

all: $(TARGET)

$(TARGET): audiod.c
	$(CC) $(CFLAGS) -o $@ $< $(FRAMEWORKS)

clean:
	rm -f $(TARGET)

install: $(TARGET)
	cp $(TARGET) /usr/local/bin/audiod
