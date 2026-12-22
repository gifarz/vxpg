package main

import (
	"encoding/binary"
	"errors"
	"unicode/utf8"
)

// rawBytesCodec lets gRPC transmit pre-encoded protobuf payloads without protoc.
type rawBytesCodec struct{}

func (rawBytesCodec) Name() string { return "proto" }

func (rawBytesCodec) Marshal(v any) ([]byte, error) {
	b, ok := v.([]byte)
	if !ok {
		return nil, errors.New("rawBytesCodec: expected []byte")
	}
	return b, nil
}

func (rawBytesCodec) Unmarshal(data []byte, v any) error {
	out, ok := v.(*[]byte)
	if !ok {
		return errors.New("rawBytesCodec: expected *[]byte")
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	*out = cp
	return nil
}

func appendVarint(dst []byte, v uint64) []byte {
	var buf [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(buf[:], v)
	return append(dst, buf[:n]...)
}

func appendBytesField(dst []byte, fieldNum uint64, val []byte) []byte {
	if len(val) == 0 {
		return dst
	}
	tag := (fieldNum << 3) | 2
	dst = appendVarint(dst, tag)
	dst = appendVarint(dst, uint64(len(val)))
	return append(dst, val...)
}

func appendStringField(dst []byte, fieldNum uint64, val string) []byte {
	return appendBytesField(dst, fieldNum, []byte(val))
}

func encodeBoolTrue() []byte {
	return []byte{0x08, 0x01}
}

func encodePayloadString(s string) []byte {
	return appendStringField(nil, 1, s)
}

type configureRequest struct {
	Config  string
	Machine string
	Why     uint64
}

func parseConfigureRequest(data []byte) configureRequest {
	var req configureRequest
	i := 0
	for i < len(data) {
		tag, n := binary.Uvarint(data[i:])
		if n <= 0 {
			break
		}
		i += n
		fieldNum := tag >> 3
		wireType := tag & 0x07
		switch wireType {
		case 0: // varint
			v, m := binary.Uvarint(data[i:])
			if m <= 0 {
				return req
			}
			i += m
			if fieldNum == 3 {
				req.Why = v
			}
		case 1: // 64-bit
			if i+8 > len(data) {
				return req
			}
			i += 8
		case 2: // length-delimited
			l, m := binary.Uvarint(data[i:])
			if m <= 0 || i+m+int(l) > len(data) {
				return req
			}
			i += m
			val := data[i : i+int(l)]
			i += int(l)
			switch fieldNum {
			case 1:
				req.Config = string(val)
			case 2:
				req.Machine = string(val)
			}
		case 5: // 32-bit
			if i+4 > len(data) {
				return req
			}
			i += 4
		default:
			return req
		}
	}
	return req
}

func parseHookRequest(data []byte) uint64 {
	var moment uint64
	i := 0
	for i < len(data) {
		tag, n := binary.Uvarint(data[i:])
		if n <= 0 {
			break
		}
		i += n
		fieldNum := tag >> 3
		wireType := tag & 0x07
		if wireType == 0 {
			v, m := binary.Uvarint(data[i:])
			if m <= 0 {
				break
			}
			i += m
			if fieldNum == 1 {
				moment = v
			}
		} else {
			break
		}
	}
	return moment
}

func parsePayloadString(data []byte) string {
	i := 0
	for i < len(data) {
		tag, n := binary.Uvarint(data[i:])
		if n <= 0 {
			break
		}
		i += n
		fieldNum := tag >> 3
		wireType := tag & 0x07
		if wireType == 2 {
			l, m := binary.Uvarint(data[i:])
			if m <= 0 || i+m+int(l) > len(data) {
				break
			}
			i += m
			val := data[i : i+int(l)]
			i += int(l)
			if fieldNum == 1 && utf8.Valid(val) {
				return string(val)
			}
		} else if wireType == 0 {
			_, m := binary.Uvarint(data[i:])
			if m <= 0 {
				break
			}
			i += m
		} else {
			break
		}
	}
	return ""
}
