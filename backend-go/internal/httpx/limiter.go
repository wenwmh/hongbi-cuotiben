package httpx

import (
	"container/list"
	"math"
	"sync"
	"time"
)

const maxLimiterBuckets = 10000

type limitBucket struct {
	key   string
	count int
	until time.Time
	elem  *list.Element
}

// WindowLimiter provides bounded, thread-safe rate limiting matching LoginLimiter in security.ts.
// Because every bucket uses the same fixed window duration, the FIFO order list stays sorted by
// expiration time, enabling O(1) amortized expiration pruning and O(1) oldest-key eviction.
type WindowLimiter struct {
	mu      sync.Mutex
	max     int
	window  time.Duration
	buckets map[string]*limitBucket
	order   *list.List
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
		order:   list.New(),
		nowFn:   time.Now,
	}
}

func (l *WindowLimiter) deleteLocked(b *limitBucket) {
	if b.elem != nil {
		l.order.Remove(b.elem)
		b.elem = nil
	}
	delete(l.buckets, b.key)
}

func (l *WindowLimiter) pruneExpiredLocked(now time.Time) {
	for front := l.order.Front(); front != nil; {
		next := front.Next()
		b := front.Value.(*limitBucket)
		if b.until.After(now) {
			break
		}
		l.deleteLocked(b)
		front = next
	}
}

func (l *WindowLimiter) evictOldestLocked() {
	if front := l.order.Front(); front != nil {
		l.deleteLocked(front.Value.(*limitBucket))
	}
}

func (l *WindowLimiter) putFreshLocked(key string, now time.Time) *limitBucket {
	if prev, ok := l.buckets[key]; ok {
		l.deleteLocked(prev)
	}
	b := &limitBucket{
		key:   key,
		count: 1,
		until: now.Add(l.window),
	}
	b.elem = l.order.PushBack(b)
	l.buckets[key] = b
	return b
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
		l.putFreshLocked(key, now)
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
		l.deleteLocked(b)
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
		l.putFreshLocked(key, now)
		return 1
	}
	b.count++
	return b.count
}

// Reset clears the limiter bucket for key (e.g. after successful login).
func (l *WindowLimiter) Reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if b, ok := l.buckets[key]; ok {
		l.deleteLocked(b)
	}
}

func retrySeconds(rem time.Duration) int {
	sec := int(math.Ceil(rem.Seconds()))
	if sec < 1 {
		return 1
	}
	return sec
}
