//go:build !darwin && !linux && !windows

package main

func watchParentPID(_ int, _ <-chan struct{}, _ func()) {}
