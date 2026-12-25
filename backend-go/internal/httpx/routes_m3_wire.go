package httpx

// wireM3UndoInvalidator connects M3-C's OnInvalidateUndo callback to M3-B's
// grading.Service UndoStore invalidator whenever both modules are mounted on s,
// regardless of route module registration order.
func wireM3UndoInvalidator(s *Server) {
	gradingSvc := GradingService(s)
	if gradingSvc == nil || ClassroomService(s) == nil {
		return
	}
	SetM3CUndoInvalidator(s, gradingSvc.InvalidateUndoResults)
}
