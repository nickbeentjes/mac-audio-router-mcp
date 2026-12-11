/*
 * coreaudio_backend.h - audio_backend implemented on the CoreAudio HAL.
 */
#ifndef AUDIOD_COREAUDIO_BACKEND_H
#define AUDIOD_COREAUDIO_BACKEND_H

#include "dispatch.h"

const struct audio_backend *coreaudio_backend(void);

#endif /* AUDIOD_COREAUDIO_BACKEND_H */
