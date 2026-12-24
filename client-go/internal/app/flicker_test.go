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
	composer := a.ui.composerRev.Get()
	modal := a.ui.modalRev.Get()
	rail := a.ui.railRev.Get()
	a.postRail(tailEvent{tail: &tailResult{convID: 3, at: a.workspace.now}})
	if got := a.ui.railRev.Get(); got != rail+1 {
		t.Fatalf("railRev = %d, want %d", got, rail+1)
	}
	if got := a.ui.composerRev.Get(); got != composer {
		t.Fatalf("composerRev changed: %d -> %d", composer, got)
	}
	if got := a.ui.modalRev.Get(); got != modal {
		t.Fatalf("modalRev changed: %d -> %d", modal, got)
	}
}

// Background ticks leave an open modal region alone so the picker does not
// flicker while the reader is choosing a model.
func TestBackgroundInvalidationPreservesModal(t *testing.T) {
	a := newApp(Config{})
	defer a.Close()
	a.openModal(modalModelPick)
	modal := a.ui.modalRev.Get()
	composer := a.ui.composerRev.Get()
	rail := a.ui.railRev.Get()
	a.bumpBackground()
	if got := a.ui.modalRev.Get(); got != modal {
		t.Fatalf("modalRev changed on background bump: %d -> %d", modal, got)
	}
	if a.ui.composerRev.Get() == composer || a.ui.railRev.Get() == rail {
		t.Fatal("background bump should still update non-modal regions")
	}
}

// Modal state changes explicitly wake the modal region.
func TestModalStateChangeWakesModalRegion(t *testing.T) {
	a := newApp(Config{})
	defer a.Close()
	a.openModal(modalModelPick)
	before := a.ui.modalRev.Get()
	a.applyModels(nil, nil)
	if a.ui.modalRev.Get() == before {
		t.Fatal("applyModels did not wake modalRev")
	}
}
