package main

import "testing"

func TestMergePagePFNs(t *testing.T) {
	runs, total := mergePagePFNs([]uint64{105, 0, 101, 102, 102, 100, 106, 200})
	if total != 6 {
		t.Fatalf("total = %d, want 6", total)
	}
	want := []GpaPageRun{
		{FromPage: 100, Pages: 3},
		{FromPage: 105, Pages: 2},
		{FromPage: 200, Pages: 1},
	}
	if len(runs) != len(want) {
		t.Fatalf("len(runs) = %d, want %d (%+v)", len(runs), len(want), runs)
	}
	for i := range want {
		if runs[i] != want[i] {
			t.Fatalf("runs[%d] = %+v, want %+v", i, runs[i], want[i])
		}
	}
	v, err := parseHexUint64("0x7f1234560000")
	if err != nil || v != 0x7f1234560000 {
		t.Fatalf("parseHexUint64 failed: v=%#x err=%v", v, err)
	}
}
