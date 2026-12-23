package app

import (
	"testing"
)

// A tail probe updates the rail only; it must not touch the composer or an open
// model picker.
func TestTailEventOnlyBumpsRailRev(t *testing.T) {
	a := newApp(Config{})
	defer a.Close()
	a.openModal(modalModelPick)
	composer := a.composerRev.Get()
	modal := a.modalRev.Get()
	rail := a.railRev.Get()
	a.postRail(tailEvent{tail: &tailResult{convID: 3, at: a.now}})
	if got := a.railRev.Get(); got != rail+1 {
		t.Fatalf("railRev = %d, want %d", got, rail+1)
	}
	if got := a.composerRev.Get(); got != composer {
		t.Fatalf("composerRev changed: %d -> %d", composer, got)
	}
	if got := a.modalRev.Get(); got != modal {
		t.Fatalf("modalRev changed: %d -> %d", modal, got)
	}
}

// Background ticks leave an open modal region alone so the picker does not
// flicker while the reader is choosing a model.
func TestBackgroundInvalidationPreservesModal(t *testing.T) {
	a := newApp(Config{})
	defer a.Close()
	a.openModal(modalModelPick)
	modal := a.modalRev.Get()
	composer := a.composerRev.Get()
	rail := a.railRev.Get()
	a.bumpBackground()
	if got := a.modalRev.Get(); got != modal {
		t.Fatalf("modalRev changed on background bump: %d -> %d", modal, got)
	}
	if a.composerRev.Get() == composer || a.railRev.Get() == rail {
		t.Fatal("background bump should still update non-modal regions")
	}
}

// Modal state changes explicitly wake the modal region.
func TestModalStateChangeWakesModalRegion(t *testing.T) {
	a := newApp(Config{})
	defer a.Close()
	a.openModal(modalModelPick)
	before := a.modalRev.Get()
	a.applyModels(nil, nil)
	if a.modalRev.Get() == before {
		t.Fatal("applyModels did not wake modalRev")
	}
}
