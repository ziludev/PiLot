package app

// indexed pairs a row of a plain slice with its position, so a list can key
// rows the way ui.List asks for one while the row body still works in indices.
type indexed[T any] struct {
	I int
	V T
}

func withIndex[T any](xs []T) []indexed[T] {
	out := make([]indexed[T], len(xs))
	for i := range xs {
		out[i] = indexed[T]{I: i, V: xs[i]}
	}
	return out
}
