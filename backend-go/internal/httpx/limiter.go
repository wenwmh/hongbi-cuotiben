package httpx

import (
	"math"
	"sync"
	"time"
)

const maxLimiterBuckets = 10000

type limitBucket struct {
	count int
	until time.Time
	seq   uint64
}

// WindowLimiter provides bounded, thread-safe rate limiting matching LoginLimiter in security.ts.
type WindowLimiter struct {
	mu      sync.Mutex
	max     int
	window  time.Duration
	buckets map[string]*limitBucket
	seq     uint64
	nowFn   func() time.Time
}

// NewWindowLimiter creates a WindowLimiter allowing max hits per window.
func NewWindowLimiter(max int, window time.Duration) *WindowLimiter {
	if max <= 0 {
		max = 8
	}
	if window <= 0 {
		window = time.Minute
	}
	return &WindowLimiter{
		max:     max,
		window:  window,
		buckets: make(map[string]*limitBucket),
		nowFn:   time.Now,
	}
}

func (l *WindowLimiter) pruneExpiredLocked(now time.Time) {
	for k, b := range l.buckets {
		if !b.until.After(now) {
			delete(l.buckets, k)
		}
	}
}

func (l *WindowLimiter) evictOldestLocked() {
	var oldestKey string
	var oldestSeq uint64
	first := true
	for k, b := range l.buckets {
		if first || b.seq < oldestSeq {
			oldestKey = k
			oldestSeq = b.seq
			first = false
		}
	}
	if !first {
		delete(l.buckets, oldestKey)
	}
}

// Take consumes one unit for key; returns (allowed, retryAfterSeconds).
func (l *WindowLimiter) Take(key string) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()

	b, exists := l.buckets[key]
	if !exists && len(l.buckets) >= maxLimiterBuckets {
		l.pruneExpiredLocked(now)
		if len(l.buckets) >= maxLimiterBuckets {
			return false, int(math.Ceil(l.window.Seconds()))
		}
	}
	if !exists || !b.until.After(now) {
		l.seq++
		l.buckets[key] = &limitBucket{
			count: 1,
			until: now.Add(l.window),
			seq:   l.seq,
		}
		return true, 0
	}
	if b.count < l.max {
		b.count++
		return true, 0
	}
	b.count++
	return false, retrySeconds(b.until.Sub(now))
}

// IsBlocked checks if key has reached max hits in the active window.
func (l *WindowLimiter) IsBlocked(key string) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()
	b, exists := l.buckets[key]
	if !exists {
		return false, 0
	}
	if !b.until.After(now) {
		delete(l.buckets, key)
		return false, 0
	}
	if b.count >= l.max {
		return true, retrySeconds(b.until.Sub(now))
	}
	return false, 0
}

// RecordFailure increments failure count for key and returns the updated count.
func (l *WindowLimiter) RecordFailure(key string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.nowFn()

	b, exists := l.buckets[key]
	if !exists && len(l.buckets) >= maxLimiterBuckets {
		l.pruneExpiredLocked(now)
		if len(l.buckets) >= maxLimiterBuckets {
			l.evictOldestLocked()
		}
	}
	if !exists || !b.until.After(now) {
		l.seq++
		l.buckets[key] = &limitBucket{
			count: 1,
			until: now.Add(l.window),
			seq:   l.seq,
		}
		return 1
	}
	b.count++
	return b.count
}

// Reset clears the limiter bucket for key (e.g. after successful login).
func (l *WindowLimiter) Reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.buckets, key)
}

func retrySeconds(rem time.Duration) int {
	sec := int(math.Ceil(rem.Seconds()))
	if sec < 1 {
		return 1
	}
	return sec
}
