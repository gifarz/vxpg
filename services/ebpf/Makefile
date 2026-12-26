CLANG ?= clang
ARCH := $(shell uname -m | sed 's/x86_64/x86/' | sed 's/aarch64/arm64/')
BPF_CFLAGS := -O2 -g -Wall -Werror -target bpf -D__TARGET_ARCH_$(ARCH)

.PHONY: all bpf bin test clean

all: bpf bin

bpf: vxpg_tap.bpf.o

vxpg_tap.bpf.o: vxpg_tap.bpf.c
	$(CLANG) $(BPF_CFLAGS) -I/usr/include/$(shell uname -m)-linux-gnu -c $< -o $@

bin:
	CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o vxpg-tap-probe .

test:
	go test -v ./...

clean:
	rm -f vxpg_tap.bpf.o vxpg-tap-probe
