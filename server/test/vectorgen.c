// Emits wire vectors using the FIRMWARE's proto.c, so the TypeScript side can
// be checked against the real encoder rather than a reimplementation of it.
#include "proto.h"
#include <stdio.h>
#include <string.h>

static void emit(const char *name, uint8_t type, uint8_t seq,
                 const uint8_t *data, size_t n) {
    uint8_t wire[PROTO_MAX_FRAME];
    size_t len = proto_encode(type, seq, data, n, wire, sizeof(wire));
    printf("  {\"name\": \"%s\", \"type\": %u, \"seq\": %u, \"payload\": \"", name, type, seq);
    for (size_t i = 0; i < n; i++) printf("%02x", data[i]);
    printf("\", \"wire\": \"");
    for (size_t i = 0; i < len; i++) printf("%02x", wire[i]);
    printf("\"}");
}

int main(void) {
    printf("[\n");

    const uint8_t empty[1] = {0};
    emit("empty", 0x10, 0, empty, 0); printf(",\n");

    const uint8_t simple[] = {0x01, 0x02, 0x03};
    emit("simple", 0x12, 7, simple, sizeof(simple)); printf(",\n");

    uint8_t zeros[16]; memset(zeros, 0, sizeof(zeros));
    emit("all_zeros", 0x11, 255, zeros, sizeof(zeros)); printf(",\n");

    // A real sample: seq 123, t=123456ms, and the exact bytes the bench ECU
    // returned for nmot, ub, wped, plsol, tmot.
    const uint8_t sample[] = {0x00, 0x7B, 0x00, 0x01, 0xE2, 0x40, 0x00, 0xB6, 0x00, 0x5E, 0x5B};
    emit("real_sample", 0x10, 42, sample, sizeof(sample)); printf(",\n");

    uint8_t ramp[100];
    for (size_t i = 0; i < sizeof(ramp); i++) ramp[i] = (uint8_t)i;
    emit("ramp100", 0x13, 9, ramp, sizeof(ramp)); printf("\n");

    printf("]\n");
    return 0;
}
