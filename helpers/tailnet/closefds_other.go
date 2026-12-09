//go:build !unix

package main

// closeInheritedFDs is a no-op on Windows, where libuv spawns helpers with an explicit handle list
// (PROC_THREAD_ATTRIBUTE_HANDLE_LIST) rather than inheriting arbitrary handles.
func closeInheritedFDs() {}
