#!/usr/bin/env bash
set -euo pipefail
# Regenerates official Go protobuf + gRPC stubs for vxpg-guest and vxpg-host.
rm -rf services/guest/pb services/host/pb
mkdir -p services/guest/pb/initpb services/guest/pb/vxpgpb services/host/pb/hostedpb services/host/pb/vxpgpb

protoc -I proto \
  --go_out=services/guest/pb/initpb --go_opt=paths=source_relative \
  --go-grpc_out=services/guest/pb/initpb --go-grpc_opt=paths=source_relative \
  proto/virtax_init.proto

protoc -I proto \
  --go_out=services/guest/pb/vxpgpb --go_opt=paths=source_relative \
  --go-grpc_out=services/guest/pb/vxpgpb --go-grpc_opt=paths=source_relative \
  proto/vxpg_guest.proto

protoc -I proto \
  --go_out=services/host/pb/hostedpb --go_opt=paths=source_relative \
  --go-grpc_out=services/host/pb/hostedpb --go-grpc_opt=paths=source_relative \
  proto/virtax_hosted.proto

protoc -I proto \
  --go_out=services/host/pb/vxpgpb --go_opt=paths=source_relative,Mvxpg_guest.proto=vxpg/host/pb/vxpgpb \
  --go-grpc_out=services/host/pb/vxpgpb --go-grpc_opt=paths=source_relative,Mvxpg_guest.proto=vxpg/host/pb/vxpgpb \
  proto/vxpg_guest.proto
